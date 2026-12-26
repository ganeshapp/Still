//! Explicit, non-mutating live-network smoke check.
//! cargo run --manifest-path src-tauri/Cargo.toml --example network_smoke -- https://example.com/feed
use still_lib::feed::Network;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let inputs: Vec<String> = std::env::args().skip(1).collect();
    if inputs.is_empty() {
        return Err("Pass one or more website/feed URLs. Add --extract before an article URL to check full-article extraction.".into());
    }
    let network = Network::new()?;
    let mut extract_next = false;
    for input in inputs {
        if input == "--extract" {
            extract_next = true;
            continue;
        }
        if extract_next {
            let article = network.extract(&input).await?;
            println!(
                "ARTICLE {} | {} HTML bytes | {} cached images",
                article.title,
                article.content.len(),
                article.content.matches("src=\"data:image/").count()
            );
            extract_next = false;
            continue;
        }
        for preview in network.discover(&input).await? {
            println!(
                "FEED {} | {} | {} articles",
                preview.title,
                preview.url,
                preview.articles.len()
            );
            let first = network.fetch_feed(&preview.url, None, None).await?;
            let second = network
                .fetch_feed(
                    &preview.url,
                    first.etag.as_deref(),
                    first.modified.as_deref(),
                )
                .await?;
            println!(
                "REFRESH {} | validators: {} | not modified: {}",
                preview.url,
                first.etag.is_some() || first.modified.is_some(),
                second.preview.is_none()
            );
        }
    }
    Ok(())
}
