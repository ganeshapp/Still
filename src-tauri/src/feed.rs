//! Feed transport, discovery, sanitization and on-device article extraction.
//! Publisher HTML never receives the privileges of the application webview.

use crate::models::{ExtractedArticle, FeedPreview, FetchResult, ParsedArticle};
use ammonia::Builder;
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use dom_smoothie::{Config, Readability};
use reqwest::{header, Client, Response, StatusCode};
use scraper::{Html, Selector};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::time::{timeout, Instant};
use url::Url;

const MAX_DOCUMENT: usize = 12 * 1024 * 1024;
const MAX_IMAGE: usize = 3 * 1024 * 1024;
const MAX_IMAGES: usize = 24;
const MAX_IMAGE_TOTAL: usize = 16 * 1024 * 1024;
const IMAGE_DEADLINE: Duration = Duration::from_secs(25);

#[derive(Clone)]
pub struct Network {
    client: Client,
}

struct Document {
    bytes: Vec<u8>,
    url: String,
    content_type: String,
    etag: Option<String>,
    modified: Option<String>,
    not_modified: bool,
}

impl Network {
    pub fn new() -> Result<Self, String> {
        let client = Client::builder()
            .user_agent(concat!(
                "Still/",
                env!("CARGO_PKG_VERSION"),
                " (macOS RSS Reader)"
            ))
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(25))
            .pool_max_idle_per_host(4)
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 8 {
                    attempt.error("The site redirected too many times")
                } else if !matches!(attempt.url().scheme(), "http" | "https")
                    || !attempt.url().username().is_empty()
                    || attempt.url().password().is_some()
                {
                    attempt.error("The site redirected to an unsupported address")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|e| format!("Could not prepare networking: {e}"))?;
        Ok(Self { client })
    }

    async fn document(
        &self,
        url: &str,
        etag: Option<&str>,
        modified: Option<&str>,
    ) -> Result<Document, String> {
        let url = normalize_url(url)?;
        let mut request = self.client.get(url.clone()).header(header::ACCEPT,
            "application/atom+xml, application/rss+xml, application/feed+json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5");
        if let Some(value) = etag.filter(|v| !v.is_empty()) {
            request = request.header(header::IF_NONE_MATCH, value);
        }
        if let Some(value) = modified.filter(|v| !v.is_empty()) {
            request = request.header(header::IF_MODIFIED_SINCE, value);
        }
        let response = request.send().await.map_err(network_error)?;
        let status = response.status();
        let final_url = response.url().to_string();
        let header_string = |name: header::HeaderName| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        let mut document = Document {
            bytes: Vec::new(),
            url: final_url,
            content_type: header_string(header::CONTENT_TYPE).unwrap_or_default(),
            etag: header_string(header::ETAG),
            modified: header_string(header::LAST_MODIFIED),
            not_modified: status == StatusCode::NOT_MODIFIED,
        };
        if document.not_modified {
            return Ok(document);
        }
        check_status(status)?;
        document.bytes = read_bounded(response, MAX_DOCUMENT).await?;
        if document.bytes.is_empty() {
            return Err("The site returned an empty response. Try again later.".into());
        }
        Ok(document)
    }

    pub async fn fetch_feed(
        &self,
        url: &str,
        etag: Option<&str>,
        modified: Option<&str>,
    ) -> Result<FetchResult, String> {
        let document = self.document(url, etag, modified).await?;
        let preview = if document.not_modified {
            None
        } else {
            Some(parse_feed(&document.bytes, &document.url)?)
        };
        Ok(FetchResult {
            preview,
            etag: document.etag,
            modified: document.modified,
        })
    }

    pub async fn discover(&self, input: &str) -> Result<Vec<FeedPreview>, String> {
        // Total deadline prevents several broken advertised feeds from making discovery appear stuck.
        timeout(Duration::from_secs(45), self.discover_inner(input))
            .await
            .map_err(|_| {
                "Feed discovery took too long. Try the site's direct RSS or Atom feed address."
                    .to_owned()
            })?
    }

    async fn discover_inner(&self, input: &str) -> Result<Vec<FeedPreview>, String> {
        let document = self.document(input, None, None).await?;
        if let Ok(preview) = parse_feed(&document.bytes, &document.url) {
            return Ok(vec![preview]);
        }
        let page = decode_html(&document.bytes, &document.content_type);
        let mut candidates = discover_links(&page, &document.url);
        let base = normalize_url(&document.url)?;
        // Prefer advertised feed links; fallback guesses are same-origin and bounded.
        for path in [
            "feed/",
            "feed.xml",
            "rss.xml",
            "atom.xml",
            "index.xml",
            "feed.json",
        ] {
            if let Ok(candidate) = base.join(path) {
                if !candidates.contains(&candidate.to_string()) {
                    candidates.push(candidate.to_string());
                }
            }
        }
        let mut seen = HashSet::new();
        let mut results = Vec::new();
        let mut requests =
            futures::stream::iter(candidates.into_iter().take(14).map(|url| async move {
                timeout(Duration::from_secs(9), self.fetch_feed(&url, None, None))
                    .await
                    .map_err(|_| "The advertised feed did not respond.".to_owned())?
            }));
        use futures::StreamExt;
        let mut requests = requests.by_ref().buffer_unordered(4);
        while let Some(result) = requests.next().await {
            if let Ok(FetchResult {
                preview: Some(preview),
                ..
            }) = result
            {
                if seen.insert(preview.url.clone()) {
                    results.push(preview);
                }
            }
        }
        results.sort_by(|a, b| a.title.cmp(&b.title).then(a.url.cmp(&b.url)));
        if results.is_empty() {
            Err("No RSS, Atom, or JSON feed was found. Paste a direct feed address, or check the website for an RSS link.".into())
        } else {
            Ok(results)
        }
    }

    pub async fn extract(&self, url: &str) -> Result<ExtractedArticle, String> {
        let document = self.document(url, None, None).await?;
        if !document.content_type.is_empty()
            && !document.content_type.contains("html")
            && !document.content_type.starts_with("text/")
        {
            return Err(
                "This address is not a readable web page. Use Open Original to view it.".into(),
            );
        }
        let html = decode_html(&document.bytes, &document.content_type);
        let result = extract_html(&html, &document.url)?;
        let content = self.cache_images(&result.content, &document.url).await?;
        Ok(ExtractedArticle {
            content,
            title: result.title,
        })
    }

    /// Downloads only ordinary raster images. The database holds the data URLs,
    /// so backups and saved articles remain self-contained. Unavailable images
    /// keep their original URL for a later retry; the reader CSP blocks them.
    pub async fn cache_images(&self, html: &str, base: &str) -> Result<String, String> {
        let clean = sanitize_html(html, base);
        let sources = image_sources(&clean);
        if sources.is_empty() {
            return Ok(clean);
        }
        let deadline = Instant::now() + IMAGE_DEADLINE;
        let mut cached = HashMap::new();
        let mut bytes_used = 0usize;
        use futures::StreamExt;
        let mut requests = futures::stream::iter(sources.into_iter().take(MAX_IMAGES).map(
            |source| async move {
                let result = timeout(Duration::from_secs(7), self.download_image(&source)).await;
                (source, result)
            },
        ))
        .buffer_unordered(4);
        loop {
            let Ok(Some((source, result))) =
                tokio::time::timeout_at(deadline, requests.next()).await
            else {
                break;
            };
            if let Ok(Ok((mime, bytes))) = result {
                if bytes_used + bytes.len() > MAX_IMAGE_TOTAL {
                    continue;
                }
                bytes_used += bytes.len();
                cached.insert(
                    source,
                    format!("data:{mime};base64,{}", STANDARD.encode(bytes)),
                );
            }
        }
        Ok(sanitize_with_images(&clean, base, cached))
    }

    async fn download_image(&self, source: &str) -> Result<(String, Vec<u8>), String> {
        let url = normalize_url(source)?;
        let response = self
            .client
            .get(url)
            .header(
                header::ACCEPT,
                "image/avif,image/webp,image/png,image/jpeg,image/gif",
            )
            .send()
            .await
            .map_err(network_error)?;
        check_status(response.status())?;
        let declared = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let bytes = read_bounded(response, MAX_IMAGE).await?;
        let mime = raster_mime(&bytes).ok_or("The image format is unsupported")?;
        // SVG is intentionally excluded even if its MIME type claims to be PNG.
        if declared == "image/svg+xml" {
            return Err("SVG images are not cached".into());
        }
        Ok((mime.to_owned(), bytes))
    }
}

pub fn normalize_url(input: &str) -> Result<Url, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter a website or feed address.".into());
    }
    if input.len() > 8192 {
        return Err("This address is too long.".into());
    }
    let input = if input.contains("://")
        || input.starts_with("mailto:")
        || input.starts_with("javascript:")
        || input.starts_with("data:")
        || input.starts_with("file:")
    {
        input.to_owned()
    } else {
        format!("https://{input}")
    };
    let mut url = Url::parse(&input)
        .map_err(|_| "Enter a valid website address, such as https://example.com.".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Only http:// and https:// addresses are supported.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Addresses containing a username or password are not supported.".into());
    }
    url.set_fragment(None);
    Ok(url)
}

fn network_error(error: reqwest::Error) -> String {
    let mut cause = std::error::Error::source(&error);
    let mut certificate_error = false;
    while let Some(source) = cause {
        certificate_error |= source
            .to_string()
            .to_ascii_lowercase()
            .contains("certificate");
        cause = source.source();
    }
    if error.is_timeout() {
        "The site took too long to respond. Try again later.".into()
    } else if certificate_error {
        "The site's security certificate could not be verified using your Mac's trust settings. Check the address or try again later.".into()
    } else if error.is_connect() {
        "Could not connect to the site. Check the address and your internet connection.".into()
    } else if error.is_redirect() {
        "The site redirected too many times or to an unsupported address.".into()
    } else {
        format!("Could not download from the site: {}", error.without_url())
    }
}

fn check_status(status: StatusCode) -> Result<(), String> {
    if status.is_success() {
        return Ok(());
    }
    Err(match status.as_u16() {
        401 | 403 => {
            "The site refused access. It may require a login or block feed readers.".into()
        }
        404 | 410 => "This address no longer exists. Check the feed's address.".into(),
        429 => "The site is receiving too many requests. Try again later.".into(),
        500..=599 => format!(
            "The site is temporarily unavailable (HTTP {}). Try again later.",
            status.as_u16()
        ),
        _ => format!(
            "The site returned HTTP {}. Try again later.",
            status.as_u16()
        ),
    })
}

async fn read_bounded(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(format!(
            "The download exceeds the {} MB size limit.",
            limit / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(format!(
                "The download exceeds the {} MB size limit.",
                limit / (1024 * 1024)
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn decode_html(bytes: &[u8], content_type: &str) -> String {
    let charset = content_type
        .split(';')
        .find_map(|part| part.trim().strip_prefix("charset="))
        .map(|v| v.trim_matches(['\'', '"']));
    if let Some(encoding) = charset.and_then(|c| encoding_rs::Encoding::for_label(c.as_bytes())) {
        return encoding.decode(bytes).0.into_owned();
    }
    let provisional = String::from_utf8_lossy(bytes);
    let prefix: String = provisional.chars().take(8192).collect();
    let html = Html::parse_document(&prefix);
    if let Ok(selector) = Selector::parse("meta[charset]") {
        if let Some(encoding) = html
            .select(&selector)
            .filter_map(|meta| meta.value().attr("charset"))
            .find_map(|charset| encoding_rs::Encoding::for_label(charset.as_bytes()))
        {
            return encoding.decode(bytes).0.into_owned();
        }
    }
    provisional.into_owned()
}

fn parse_feed(bytes: &[u8], base: &str) -> Result<FeedPreview, String> {
    // Leave missing IDs empty so the fallback includes content for untitled entries.
    let feed = feed_rs::parser::Builder::new()
        .base_uri(Some(base))
        .sanitize_content(false)
        .id_generator(|_, _, _| String::new())
        .build()
        .parse(bytes)
        .map_err(|_| "This address did not return a valid RSS, Atom, or JSON feed.".to_owned())?;
    let base_url = normalize_url(base)?;
    let site_url = alternate_link(&feed.links, &base_url)
        .unwrap_or_else(|| base_url.origin().ascii_serialization());
    let title = feed
        .title
        .as_ref()
        .map(feed_text)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| base_url.host_str().unwrap_or("Untitled feed").to_owned());
    let description = feed.description.as_ref().map(feed_text).unwrap_or_default();
    let fallback_date = feed
        .updated
        .or(feed.published)
        .unwrap_or_else(Utc::now)
        .to_rfc3339();
    let mut seen = HashSet::new();
    let mut articles = Vec::new();
    for entry in feed.entries.into_iter().take(5000) {
        let title = entry
            .title
            .as_ref()
            .map(feed_text)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Untitled article".into());
        let url = alternate_link(&entry.links, &base_url)
            .or_else(|| {
                Url::parse(&entry.id)
                    .ok()
                    .filter(|u| matches!(u.scheme(), "http" | "https"))
                    .map(String::from)
            })
            .unwrap_or_default();
        let article_base = if url.is_empty() { base } else { &url };
        let raw = if let Some(content) = entry
            .content
            .as_ref()
            .and_then(|c| c.body.as_ref().map(|b| (b, c.content_type.to_string())))
        {
            if content.1.starts_with("text/plain") {
                plain_html(content.0)
            } else {
                content.0.clone()
            }
        } else if let Some(summary) = &entry.summary {
            if summary.content_type.to_string().starts_with("text/plain") {
                plain_html(&summary.content)
            } else {
                summary.content.clone()
            }
        } else {
            String::new()
        };
        let content = sanitize_html(&raw, article_base);
        let summary = truncate_text(&text_content(&content), 320);
        let published_at = entry
            .published
            .or(entry.updated)
            .map(|d| d.to_rfc3339())
            .unwrap_or_else(|| fallback_date.clone());
        let guid = if !entry.id.is_empty() {
            entry.id
        } else if !url.is_empty() {
            url.clone()
        } else {
            format!("still:{}", hex_digest(&format!("{title}\n{content}")))
        };
        if !seen.insert(guid.clone()) {
            continue;
        }
        let author = entry
            .authors
            .iter()
            .filter_map(|person| person.name.as_ref().or(person.email.as_ref()))
            .filter(|name| !name.is_empty())
            .cloned()
            .collect::<Vec<_>>()
            .join(", ");
        articles.push(ParsedArticle {
            guid,
            title,
            url,
            author,
            published_at,
            content,
            summary,
        });
    }
    Ok(FeedPreview {
        url: base_url.to_string(),
        site_url,
        title,
        description,
        articles,
    })
}

fn alternate_link(links: &[feed_rs::model::Link], base: &Url) -> Option<String> {
    links
        .iter()
        .filter(|l| l.rel.as_deref().is_none_or(|rel| rel == "alternate"))
        .filter(|l| {
            l.media_type
                .as_deref()
                .is_none_or(|mime| mime.contains("html"))
        })
        .filter_map(|l| base.join(&l.href).ok())
        .find(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
        })
        .map(|mut url| {
            url.set_fragment(None);
            url.to_string()
        })
}

fn discover_links(html: &str, base: &str) -> Vec<String> {
    let document = Html::parse_document(html);
    let Ok(mut base_url) = normalize_url(base) else {
        return Vec::new();
    };
    if let Ok(selector) = Selector::parse("base[href]") {
        if let Some(url) = document
            .select(&selector)
            .find_map(|node| node.value().attr("href"))
            .and_then(|value| base_url.join(value).ok())
            .filter(|url| matches!(url.scheme(), "http" | "https"))
        {
            base_url = url;
        }
    }
    let selector = Selector::parse("link[href], a[href]").expect("static selector");
    let mut found = Vec::new();
    for node in document.select(&selector) {
        let value = node.value();
        let href = value.attr("href").unwrap_or_default();
        let mime = value.attr("type").unwrap_or_default().to_ascii_lowercase();
        let rel = value.attr("rel").unwrap_or_default().to_ascii_lowercase();
        let known_type = [
            "application/rss+xml",
            "application/atom+xml",
            "application/feed+json",
            "application/json",
        ]
        .iter()
        .any(|known| mime.starts_with(known));
        let lower = href.to_ascii_lowercase();
        let known_path = lower.ends_with(".rss")
            || lower.ends_with(".atom")
            || [
                "/feed",
                "/feed/",
                "rss.xml",
                "atom.xml",
                "feed.xml",
                "index.xml",
                "feed.json",
            ]
            .iter()
            .any(|tail| lower.ends_with(tail));
        if !((value.name() == "link"
            && known_type
            && rel.split_whitespace().any(|word| word == "alternate"))
            || (value.name() == "a" && known_path))
        {
            continue;
        }
        if let Ok(mut url) = base_url.join(href) {
            if !matches!(url.scheme(), "http" | "https")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                continue;
            }
            url.set_fragment(None);
            let url = url.to_string();
            if !found.contains(&url) {
                found.push(url);
            }
            if found.len() >= 8 {
                break;
            }
        }
    }
    found
}

fn extract_html(html: &str, url: &str) -> Result<ExtractedArticle, String> {
    let config = Config {
        max_elements_to_parse: 80_000,
        char_threshold: 120,
        ..Config::default()
    };
    let mut reader = Readability::new(html, Some(url), Some(config)).map_err(|_| {
        "This page could not be prepared for reading. Use Open Original.".to_owned()
    })?;
    let article = reader.parse().map_err(|_| "The article could not be extracted. The site may require a login or JavaScript. Use Open Original to read it.".to_owned())?;
    let content = sanitize_html(&article.content, url);
    if text_content(&content).chars().count() < 60 {
        return Err(
            "This page contains too little readable text. Use Open Original to read it.".into(),
        );
    }
    Ok(ExtractedArticle {
        content,
        title: text_content(&article.title),
    })
}

pub fn sanitize_html(html: &str, base: &str) -> String {
    sanitize_with_images(html, base, HashMap::new())
}

fn sanitize_with_images(html: &str, base: &str, images: HashMap<String, String>) -> String {
    let base = Url::parse(base).ok();
    let mut builder = Builder::default();
    builder
        .url_schemes(HashSet::from(["http", "https", "data"]))
        .add_generic_attributes(&["id", "lang", "dir"])
        .add_tag_attributes("a", &["name"])
        .add_tag_attributes("img", &["width", "height"])
        .add_tag_attributes("th", &["scope"])
        .rm_tags(&["form", "input", "button", "audio", "video"])
        .attribute_filter(move |element, attribute, value| {
            if attribute == "href" || attribute == "src" {
                if element == "a" && value.starts_with('#') {
                    return Some(Cow::Borrowed(value));
                }
                if element == "img" && valid_data_image(value) {
                    return Some(Cow::Borrowed(value));
                }
                let resolved = base
                    .as_ref()
                    .and_then(|base| base.join(value).ok())
                    .or_else(|| Url::parse(value).ok())?;
                if !matches!(resolved.scheme(), "http" | "https")
                    || !resolved.username().is_empty()
                    || resolved.password().is_some()
                {
                    return None;
                }
                let resolved = resolved.to_string();
                if element == "img" {
                    return Some(Cow::Owned(
                        images.get(&resolved).cloned().unwrap_or(resolved),
                    ));
                }
                return Some(Cow::Owned(resolved));
            }
            Some(Cow::Borrowed(value))
        });
    builder.clean(html).to_string()
}

fn image_sources(html: &str) -> Vec<String> {
    let document = Html::parse_fragment(html);
    let selector = Selector::parse("img[src]").expect("static selector");
    let mut sources = Vec::new();
    for image in document.select(&selector) {
        // Known one-pixel tracking images are neither downloaded nor displayed.
        let small = ["width", "height"].iter().any(|attr| {
            image
                .value()
                .attr(attr)
                .and_then(|n| n.parse::<u32>().ok())
                .is_some_and(|n| n <= 1)
        });
        if small {
            continue;
        }
        if let Some(source) = image
            .value()
            .attr("src")
            .filter(|src| src.starts_with("http://") || src.starts_with("https://"))
        {
            if !sources.iter().any(|s| s == source) {
                sources.push(source.to_owned());
            }
        }
    }
    sources
}

fn valid_data_image(value: &str) -> bool {
    if value.len() > MAX_IMAGE * 4 / 3 + 100 {
        return false;
    }
    [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
    ]
    .iter()
    .any(|mime| value.starts_with(&format!("data:{mime};base64,")))
}

fn raster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 16
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        Some("image/avif")
    } else {
        None
    }
}

fn text_content(html: &str) -> String {
    let clean = Builder::default().clean(html).to_string();
    Html::parse_fragment(&clean)
        .root_element()
        .text()
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn feed_text(text: &feed_rs::model::Text) -> String {
    if text.content_type.to_string().starts_with("text/plain") {
        text.content
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        text_content(&text.content)
    }
}

fn plain_html(text: &str) -> String {
    let text = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<p>{}</p>",
        text.replace("\n\n", "</p><p>").replace('\n', "<br>")
    )
}

fn truncate_text(text: &str, length: usize) -> String {
    let mut chars = text.chars();
    let mut result: String = chars.by_ref().take(length).collect();
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

fn hex_digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RSS: &str = r#"<?xml version="1.0"?><rss version="2.0"><channel><title>Small &amp; Good</title><link>https://example.com</link><description>A feed</description><item><guid>article-1</guid><title>First story</title><link>https://example.com/story</link><pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate><description><![CDATA[<p>Hello <strong>reader</strong></p><script>alert(1)</script><img src="/photo.png">]]></description></item></channel></rss>"#;

    #[test]
    fn rss_keeps_rich_content_and_removes_active_html() {
        let feed = parse_feed(RSS.as_bytes(), "https://example.com/feed").unwrap();
        assert_eq!(feed.title, "Small & Good");
        assert_eq!(feed.articles[0].guid, "article-1");
        assert!(feed.articles[0].content.contains("<strong>reader</strong>"));
        assert!(!feed.articles[0].content.contains("script"));
        assert!(feed.articles[0]
            .content
            .contains("https://example.com/photo.png"));
        assert!(feed.articles[0].published_at.starts_with("2026-12-01"));
    }

    #[test]
    fn atom_resolves_links_and_escapes_plain_text() {
        let atom = r#"<feed xmlns="http://www.w3.org/2005/Atom"><title>Notes</title><id>feed</id><updated>2026-01-02T00:00:00Z</updated><entry><id>one</id><title>A note</title><link href="/one"/><content type="text">code &lt;script&gt; &amp; more</content></entry></feed>"#;
        let feed = parse_feed(atom.as_bytes(), "https://example.com/atom").unwrap();
        assert_eq!(feed.articles[0].url, "https://example.com/one");
        assert!(feed.articles[0].content.contains("&lt;script&gt;"));
        assert_eq!(feed.articles[0].summary, "code <script> & more");
    }

    #[test]
    fn json_feed_and_missing_ids_are_supported() {
        let json = r#"{"version":"https://jsonfeed.org/version/1.1","title":"Daily","home_page_url":"https://example.com","items":[{"id":"a","url":"https://example.com/a","content_html":"<p>Text</p>","date_published":"2026-02-01T00:00:00Z"}]}"#;
        assert_eq!(
            parse_feed(json.as_bytes(), "https://example.com/feed.json")
                .unwrap()
                .articles[0]
                .guid,
            "a"
        );
        let rss = "<rss version=\"2.0\"><channel><title>Feed</title><item><description>Anonymous text</description></item></channel></rss>";
        let first = parse_feed(rss.as_bytes(), "https://example.com/feed").unwrap();
        let second = parse_feed(rss.as_bytes(), "https://example.com/feed").unwrap();
        assert_eq!(first.articles[0].guid, second.articles[0].guid);
        assert!(first.articles[0].url.is_empty());
    }

    #[test]
    fn discovery_obeys_document_base_deduplicates_and_rejects_schemes() {
        let html = r#"<base href="https://example.com/blog/"><link rel="alternate" type="application/rss+xml" href="feed.xml"><link rel="alternate" type="application/rss+xml" href="feed.xml"><link rel="alternate" type="application/rss+xml" href="file:///etc/passwd"><a href="/feed.json">JSON</a>"#;
        assert_eq!(
            discover_links(html, "https://example.com"),
            vec![
                "https://example.com/blog/feed.xml",
                "https://example.com/feed.json"
            ]
        );
    }

    #[test]
    fn sanitizer_preserves_footnotes_and_tables_but_blocks_active_content() {
        let html = r##"<p id="fn1">Note <a href="#fn1">1</a><a href="/article">article</a></p><table><tr><td>cell</td></tr></table><iframe src="https://evil.test"></iframe><img src="javascript:alert(1)" onerror="alert(1)"><a href="data:text/html,haha">bad</a><img src="data:image/svg+xml;base64,PHN2Zz4="><script>steal()</script><style>body{display:none}</style>"##;
        let safe = sanitize_html(html, "https://example.com/post");
        assert!(safe.contains("id=\"fn1\""));
        assert!(safe.contains("href=\"#fn1\""));
        assert!(safe.contains("https://example.com/article"));
        assert!(safe.contains("<table>"));
        for bad in [
            "iframe",
            "onerror",
            "javascript:",
            "data:text",
            "image/svg",
            "steal()",
            "display:none",
        ] {
            assert!(!safe.contains(bad), "{safe}");
        }
    }

    #[test]
    fn urls_and_raster_images_are_validated() {
        assert_eq!(
            normalize_url(" example.com/feed#top ").unwrap().as_str(),
            "https://example.com/feed"
        );
        for url in [
            "file:///tmp/a",
            "javascript:alert(1)",
            "https://user:password@example.com/",
        ] {
            assert!(normalize_url(url).is_err());
        }
        assert_eq!(raster_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(raster_mime(b"<svg onload=\"evil\">"), None);
        assert_eq!(image_sources("<img width=\"1\" src=\"https://tracker.test/t\"><img src=\"https://example.com/a.png\"><img src=\"https://example.com/a.png\">"), vec!["https://example.com/a.png"]);
    }

    #[test]
    fn local_readability_extracts_article_and_discards_navigation() {
        let paragraph = "This is a thoughtful article about reading and the pleasure of discovering ideas. It has enough complete sentences to distinguish the article from navigation, advertisements, and unrelated links. We preserve the full text, semantic paragraphs, and the author's deliberate emphasis. ";
        let html = format!("<html><head><title>A quiet morning</title></head><body><nav><a href='/'>Navigation junk</a></nav><article><h1>A quiet morning</h1><p>{}</p><p>{}</p><p>{}</p></article><footer>Footer junk</footer></body></html>", paragraph, paragraph, paragraph);
        let article = extract_html(&html, "https://example.com/a").unwrap();
        assert_eq!(article.title, "A quiet morning");
        assert!(article.content.contains("thoughtful article"));
        assert!(!article.content.contains("Navigation junk"));
    }

    #[tokio::test]
    async fn conditional_refresh_and_http_errors_are_understandable() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for status in ["304 Not Modified", "429 Too Many Requests"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 8192];
                let len = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..len]).to_lowercase();
                if status.starts_with("304") {
                    assert!(request.contains("if-none-match: \"v1\""));
                }
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\nETag: \"v1\"\r\n\r\n").unwrap();
            }
        });
        let network = Network::new().unwrap();
        let url = format!("http://{address}/feed");
        let response = network
            .fetch_feed(&url, Some("\"v1\""), None)
            .await
            .unwrap();
        assert!(response.preview.is_none());
        assert_eq!(response.etag.as_deref(), Some("\"v1\""));
        assert!(network
            .fetch_feed(&url, None, None)
            .await
            .unwrap_err()
            .contains("too many requests"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn redirects_use_the_final_feed_address() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for path in ["/old", "/feed"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 8192];
                let len = stream.read(&mut request).unwrap();
                assert!(
                    String::from_utf8_lossy(&request[..len]).starts_with(&format!("GET {path} "))
                );
                if path == "/old" {
                    write!(stream, "HTTP/1.1 302 Found\r\nLocation: /feed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                } else {
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/rss+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{RSS}", RSS.len()).unwrap();
                }
            }
        });
        let preview = Network::new()
            .unwrap()
            .fetch_feed(&format!("http://{address}/old"), None, None)
            .await
            .unwrap()
            .preview
            .unwrap();
        assert_eq!(preview.url, format!("http://{address}/feed"));
        assert_eq!(preview.articles.len(), 1);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn oversized_responses_are_rejected_before_download() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            stream.read(&mut request).unwrap();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_DOCUMENT + 1
            )
            .unwrap();
        });
        let error = Network::new()
            .unwrap()
            .fetch_feed(&format!("http://{address}/feed"), None, None)
            .await
            .unwrap_err();
        assert!(error.contains("size limit"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn website_discovery_follows_advertised_feed_links() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            // One website request, one advertised feed and six fallback paths.
            for _ in 0..8 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 8192];
                let len = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..len]);
                let path = request.split_whitespace().nth(1).unwrap();
                let (status, content_type, body) = match path {
                    "/" => (
                        "200 OK",
                        "text/html",
                        r#"<html><head><link rel="alternate" type="application/rss+xml" href="/updates.xml"></head><body>My blog</body></html>"#,
                    ),
                    "/updates.xml" => ("200 OK", "application/rss+xml", RSS),
                    _ => ("404 Not Found", "text/plain", "Not found"),
                };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let feeds = Network::new()
            .unwrap()
            .discover(&format!("http://{address}/"))
            .await
            .unwrap();
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].url, format!("http://{address}/updates.xml"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn cached_raster_images_are_embedded_and_reused_offline() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=").unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            stream.read(&mut request).unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", png.len()).unwrap();
            stream.write_all(&png).unwrap();
        });
        let network = Network::new().unwrap();
        let base = format!("http://{address}/story");
        let html = network
            .cache_images("<p>Text</p><img src='/photo.png' alt='A photo'>", &base)
            .await
            .unwrap();
        server.join().unwrap();
        assert!(html.contains("src=\"data:image/png;base64,"));
        assert!(!html.contains("/photo.png"));
        // The fixture server is gone; a second cache pass needs no network.
        assert_eq!(network.cache_images(&html, &base).await.unwrap(), html);
    }
}
