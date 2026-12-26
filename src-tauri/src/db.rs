//! The local library is the source of truth. Mutations are transactional and the
//! full-text index lives in the same SQLite file as articles and preferences.
use crate::models::*;
use chrono::{Duration, Utc};
use quick_xml::{events::Event, Reader};
use rusqlite::{
    backup::Backup, params, params_from_iter, types::Value, Connection, OpenFlags,
    OptionalExtension, Row,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    time::Duration as StdDuration,
};
use url::Url;

const APPLICATION_ID: i64 = 0x5354494c;
const SCHEMA_VERSION: i64 = 1;
// This optional cache lives alongside the v1 library. Creating it on the first
// write also handles a restore from a pre-translation backup without modifying
// the backup or requiring a second migration after the atomic restore.
const TRANSLATION_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS article_translations (
        id INTEGER PRIMARY KEY,
        article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
        digest BLOB NOT NULL,
        translated TEXT NOT NULL,
        UNIQUE(digest,article_id)
    );
    CREATE INDEX IF NOT EXISTS translations_by_article ON article_translations(article_id);";
const MAX_TRANSLATIONS: i64 = 16_384;
const MAX_TRANSLATED_BYTES: usize = 8_192;
const ARTICLE_COLUMNS: &str = "a.id,a.feed_id,f.title,a.title,a.url,a.author,a.published_at,a.summary,a.is_read,a.is_saved,a.reading_progress,(a.full_content IS NOT NULL)";
type Result<T> = std::result::Result<T, String>;

#[derive(Clone)]
struct PreviousState {
    id: i64,
    is_read: bool,
    is_saved: bool,
}

pub struct Store {
    conn: Connection,
    undo: VecDeque<Vec<PreviousState>>,
}

fn err(error: impl std::fmt::Display) -> String {
    format!("Library: {error}")
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn translation_key(source: &str, target: &str, text: &str) -> [u8; 32] {
    // Changing segmentation or translation semantics can invalidate this namespace.
    let mut hash = Sha256::new();
    hash.update(b"still.argos.zh1.9-ko1.1.v1");
    for part in [source, target, text] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    hash.finalize().into()
}
fn searchable_text(content: &str, full_content: Option<&str>) -> String {
    let document = scraper::Html::parse_fragment(full_content.unwrap_or(content));
    document.root_element().text().collect::<Vec<_>>().join(" ")
}
fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 160 {
        return Err("Choose a name between 1 and 160 characters.".into());
    }
    Ok(name)
}

fn canonical_url(input: &str) -> Result<String> {
    let mut url =
        Url::parse(input.trim()).map_err(|_| "This is not a valid web address.".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Feed addresses must use http or https.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Feed addresses cannot contain passwords or user names.".into());
    }
    url.set_fragment(None);
    Ok(url.to_string())
}

fn article_summary(row: &Row<'_>) -> rusqlite::Result<ArticleSummary> {
    Ok(ArticleSummary {
        id: row.get(0)?,
        feed_id: row.get(1)?,
        feed_title: row.get(2)?,
        title: row.get(3)?,
        url: row.get(4)?,
        author: row.get(5)?,
        published_at: row.get(6)?,
        summary: row.get(7)?,
        is_read: row.get(8)?,
        is_saved: row.get(9)?,
        reading_progress: row.get(10)?,
        has_full_content: row.get(11)?,
    })
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(err)?;
        }
        let conn = Connection::open(path).map_err(err)?;
        conn.busy_timeout(StdDuration::from_secs(5)).map_err(err)?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(err)?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(err)?;
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(err)?;
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(err)?;
        let app_id: i64 = conn
            .pragma_query_value(None, "application_id", |r| r.get(0))
            .map_err(err)?;
        if version > SCHEMA_VERSION {
            return Err(
                "This library was created by a newer version of Still. Update the app to open it."
                    .into(),
            );
        }
        if app_id != 0 && app_id != APPLICATION_ID {
            return Err("This file is not a Still library.".into());
        }
        if version == 0 {
            conn.execute_batch(
                "BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS folders (
                   id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(trim(name))>0));
                 CREATE TABLE IF NOT EXISTS feeds (
                   id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL UNIQUE, site_url TEXT NOT NULL DEFAULT '',
                   title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
                   folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
                   active INTEGER NOT NULL DEFAULT 1 CHECK(active IN(0,1)),
                   last_checked TEXT, error TEXT, etag TEXT, modified TEXT);
                 CREATE TABLE IF NOT EXISTS articles (
                   id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
                   guid TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
                   author TEXT NOT NULL DEFAULT '', published_at TEXT NOT NULL, received_at TEXT NOT NULL,
                   summary TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', full_content TEXT,
                   search_text TEXT NOT NULL DEFAULT '',
                   is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN(0,1)),
                   is_saved INTEGER NOT NULL DEFAULT 0 CHECK(is_saved IN(0,1)),
                   reading_progress REAL NOT NULL DEFAULT 0 CHECK(reading_progress>=0 AND reading_progress<=1));
                 CREATE UNIQUE INDEX IF NOT EXISTS article_guid ON articles(feed_id,guid) WHERE guid<>'';
                 CREATE UNIQUE INDEX IF NOT EXISTS article_url ON articles(feed_id,url) WHERE url<>'';
                 CREATE INDEX IF NOT EXISTS article_date ON articles(published_at DESC,id DESC);
                 CREATE INDEX IF NOT EXISTS article_feed_date ON articles(feed_id,published_at DESC,id DESC);
                 CREATE INDEX IF NOT EXISTS article_unread ON articles(is_read,published_at DESC);
                 CREATE INDEX IF NOT EXISTS article_saved ON articles(is_saved,published_at DESC);
                 CREATE TABLE IF NOT EXISTS article_tombstones (
                   feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
                   guid TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY(feed_id,guid,url));
                 CREATE INDEX IF NOT EXISTS tombstone_guid ON article_tombstones(feed_id,guid);
                 CREATE INDEX IF NOT EXISTS tombstone_url ON article_tombstones(feed_id,url);
                 CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
                 CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(title,author,summary,search_text,
                   content='articles',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
                 CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
                   INSERT INTO articles_fts(rowid,title,author,summary,search_text)
                   VALUES(new.id,new.title,new.author,new.summary,new.search_text); END;
                 CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
                   INSERT INTO articles_fts(articles_fts,rowid,title,author,summary,search_text)
                   VALUES('delete',old.id,old.title,old.author,old.summary,old.search_text); END;
                 CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE OF title,author,summary,search_text ON articles BEGIN
                   INSERT INTO articles_fts(articles_fts,rowid,title,author,summary,search_text)
                   VALUES('delete',old.id,old.title,old.author,old.summary,old.search_text);
                   INSERT INTO articles_fts(rowid,title,author,summary,search_text)
                   VALUES(new.id,new.title,new.author,new.summary,new.search_text); END;
                 PRAGMA application_id=1398032716;
                 PRAGMA user_version=1;
                 COMMIT;"
            ).map_err(err)?;
        }
        Ok(Self {
            conn,
            undo: VecDeque::new(),
        })
    }

    pub fn library(&self) -> Result<Library> {
        let mut statement = self.conn.prepare(
            "SELECT f.id,f.url,f.site_url,f.title,f.description,f.folder_id,
             (SELECT count(*) FROM articles a WHERE a.feed_id=f.id AND a.is_read=0),f.last_checked,f.error,f.etag,f.modified
             FROM feeds f WHERE f.active=1 ORDER BY f.title COLLATE NOCASE,f.id"
        ).map_err(err)?;
        let feeds = statement
            .query_map([], |row| {
                Ok(Feed {
                    id: row.get(0)?,
                    url: row.get(1)?,
                    site_url: row.get(2)?,
                    title: row.get(3)?,
                    description: row.get(4)?,
                    folder_id: row.get(5)?,
                    unread_count: row.get(6)?,
                    last_checked: row.get(7)?,
                    error: row.get(8)?,
                    etag: row.get(9)?,
                    modified: row.get(10)?,
                })
            })
            .map_err(err)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(err)?;
        let folders = self
            .conn
            .prepare("SELECT id,name FROM folders ORDER BY name COLLATE NOCASE")
            .map_err(err)?
            .query_map([], |r| {
                Ok(Folder {
                    id: r.get(0)?,
                    name: r.get(1)?,
                })
            })
            .map_err(err)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(err)?;
        let (unread_count,saved_count,article_count) = self.conn.query_row(
            "SELECT coalesce(sum(CASE WHEN a.is_read=0 AND f.active=1 THEN 1 ELSE 0 END),0),
             coalesce(sum(a.is_saved),0),count(*) FROM articles a JOIN feeds f ON f.id=a.feed_id WHERE f.active=1 OR a.is_saved=1", [],
             |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(err)?;
        Ok(Library {
            feeds,
            folders,
            unread_count,
            saved_count,
            article_count,
        })
    }

    fn query_filter(query: &ArticleQuery) -> (String, Vec<Value>) {
        let mut sql = String::from(" WHERE (f.active=1 OR a.is_saved=1)");
        let mut values = Vec::new();
        if let Some(id) = query.feed_id {
            sql.push_str(" AND a.feed_id=?");
            values.push(id.into());
        }
        if let Some(id) = query.folder_id {
            sql.push_str(" AND f.folder_id=?");
            values.push(id.into());
        }
        if query.unread_only {
            sql.push_str(" AND a.is_read=0 AND f.active=1");
        }
        if query.saved_only {
            sql.push_str(" AND a.is_saved=1");
        }
        // Quote user input as literal words. Unbalanced quotes and FTS operators
        // must never turn an ordinary search into a syntax error.
        let search = query.search.chars().take(512).collect::<String>();
        let terms = search
            .split_whitespace()
            .take(32)
            .map(|word| format!("\"{}\"*", word.replace('"', "\"\"")))
            .collect::<Vec<_>>();
        if !terms.is_empty() {
            sql.push_str(
                " AND a.id IN (SELECT rowid FROM articles_fts WHERE articles_fts MATCH ?)",
            );
            values.push(terms.join(" AND ").into());
        }
        (sql, values)
    }

    pub fn list_articles(&self, query: &ArticleQuery) -> Result<Vec<ArticleSummary>> {
        let (mut filter, mut values) = Self::query_filter(query);
        match (&query.before_date, query.before_id) {
            (Some(date), Some(id)) => {
                let date = chrono::DateTime::parse_from_rfc3339(date)
                    .map_err(|_| "This article cursor has an invalid date.".to_string())?
                    .with_timezone(&Utc)
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                filter.push_str(" AND (a.published_at<? OR (a.published_at=? AND a.id<?))");
                values.push(date.clone().into());
                values.push(date.into());
                values.push(id.into());
            }
            (None, None) => {}
            _ => return Err("An article cursor needs both a date and an article ID.".into()),
        }
        let sql = format!("SELECT {ARTICLE_COLUMNS} FROM articles a JOIN feeds f ON a.feed_id=f.id{filter} ORDER BY a.published_at DESC,a.id DESC LIMIT ? OFFSET ?");
        values.push(query.limit.clamp(1, 500).into());
        values.push(query.offset.max(0).into());
        self.conn
            .prepare(&sql)
            .map_err(err)?
            .query_map(params_from_iter(values), article_summary)
            .map_err(err)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(err)
    }

    pub fn article(&self, id: i64) -> Result<Article> {
        self.conn.query_row(&format!("SELECT {ARTICLE_COLUMNS},a.content,a.full_content FROM articles a JOIN feeds f ON f.id=a.feed_id WHERE a.id=?"),[id],|row| {
            Ok(Article { summary:article_summary(row)?,content:row.get(12)?,full_content:row.get(13)? })
        }).optional().map_err(err)?.ok_or_else(|| "This article is no longer in your library.".into())
    }

    pub fn subscribe(&mut self, preview: &FeedPreview, folder_id: Option<i64>) -> Result<i64> {
        let url = canonical_url(&preview.url)?;
        let title = if preview.title.trim().is_empty() {
            url.clone()
        } else {
            preview.title.trim().chars().take(500).collect()
        };
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute(
            "INSERT INTO feeds(url,site_url,title,description,folder_id) VALUES(?,?,?,?,?)
            ON CONFLICT(url) DO UPDATE SET active=1,folder_id=excluded.folder_id,error=NULL",
            params![url, preview.site_url, title, preview.description, folder_id],
        )
        .map_err(err)?;
        let id = tx
            .query_row("SELECT id FROM feeds WHERE url=?", [url], |r| r.get(0))
            .map_err(err)?;
        Self::ingest_entries(&tx, id, &preview.articles)?;
        tx.execute(
            "UPDATE feeds SET last_checked=? WHERE id=?",
            params![now(), id],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(id)
    }

    fn ingest_entries(
        conn: &Connection,
        feed_id: i64,
        articles: &[ParsedArticle],
    ) -> Result<usize> {
        let mut added = 0;
        for item in articles {
            let url = if item.url.is_empty() {
                String::new()
            } else {
                canonical_url(&item.url).unwrap_or_default()
            };
            let guid = if item.guid.is_empty() && url.is_empty() {
                format!("fallback:{}:{}", item.title, item.published_at)
            } else {
                item.guid.clone()
            };
            let existing:Option<i64> = conn.query_row(
                "SELECT id FROM articles WHERE feed_id=? AND ((guid<>'' AND guid=?) OR (url<>'' AND url=?)) ORDER BY id LIMIT 1",
                params![feed_id,guid,url],|r|r.get(0)).optional().map_err(err)?;
            let published = chrono::DateTime::parse_from_rfc3339(&item.published_at)
                .map(|d| {
                    d.with_timezone(&Utc)
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .unwrap_or_else(|_| now());
            if let Some(id) = existing {
                // Only publisher metadata changes. Cached full articles, read/save
                // flags and reading progress belong to the reader and survive.
                let (cached, full): (String, Option<String>) = conn
                    .query_row(
                        "SELECT content,full_content FROM articles WHERE id=?",
                        [id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .map_err(err)?;
                let content = if cached.contains("data:image/") {
                    cached.as_str()
                } else {
                    item.content.as_str()
                };
                conn.execute("UPDATE articles SET title=?,author=?,summary=?,content=?,search_text=? WHERE id=?",
                    params![item.title,item.author,item.summary,content,searchable_text(content,full.as_deref()),id]).map_err(err)?;
            } else {
                let already_cleaned=conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM article_tombstones WHERE feed_id=? AND ((guid<>'' AND guid=?) OR (url<>'' AND url=?)))",
                    params![feed_id,guid,url],|r|r.get::<_,bool>(0)).map_err(err)?;
                if already_cleaned {
                    continue;
                }
                conn.execute("INSERT INTO articles(feed_id,guid,title,url,author,published_at,received_at,summary,content,search_text) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    params![feed_id,guid,item.title,url,item.author,published,now(),item.summary,item.content,searchable_text(&item.content,None)]).map_err(err)?;
                added += 1;
            }
        }
        Ok(added)
    }

    pub fn ingest(&mut self, feed_id: i64, fetched: &FetchResult) -> Result<usize> {
        let tx = self.conn.transaction().map_err(err)?;
        let active = tx
            .query_row("SELECT active FROM feeds WHERE id=?", [feed_id], |r| {
                r.get::<_, bool>(0)
            })
            .optional()
            .map_err(err)?;
        if active != Some(true) {
            return Ok(0);
        }
        let added = if let Some(preview) = &fetched.preview {
            Self::ingest_entries(&tx, feed_id, &preview.articles)?
        } else {
            0
        };
        tx.execute("UPDATE feeds SET last_checked=?,error=NULL,etag=coalesce(?,etag),modified=coalesce(?,modified) WHERE id=?",
            params![now(),fetched.etag,fetched.modified,feed_id]).map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(added)
    }

    pub fn record_feed_error(&self, feed_id: i64, error: &str) -> Result<()> {
        self.conn
            .execute(
                "UPDATE feeds SET last_checked=?,error=? WHERE id=?",
                params![now(), error.chars().take(1000).collect::<String>(), feed_id],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn set_article_state(
        &mut self,
        ids: &[i64],
        is_read: Option<bool>,
        is_saved: Option<bool>,
    ) -> Result<usize> {
        if is_read.is_none() && is_saved.is_none() {
            return Ok(0);
        }
        let tx = self.conn.transaction().map_err(err)?;
        let mut prior = Vec::new();
        let mut seen = HashSet::new();
        for &id in ids {
            if !seen.insert(id) {
                continue;
            }
            let state = tx
                .query_row(
                    "SELECT is_read,is_saved FROM articles WHERE id=?",
                    [id],
                    |r| {
                        Ok(PreviousState {
                            id,
                            is_read: r.get(0)?,
                            is_saved: r.get(1)?,
                        })
                    },
                )
                .optional()
                .map_err(err)?;
            if let Some(state) = state {
                let read = is_read.unwrap_or(state.is_read);
                let saved = is_saved.unwrap_or(state.is_saved);
                if read != state.is_read || saved != state.is_saved {
                    tx.execute(
                        "UPDATE articles SET is_read=?,is_saved=? WHERE id=?",
                        params![read, saved, id],
                    )
                    .map_err(err)?;
                    prior.push(state);
                }
            }
        }
        tx.commit().map_err(err)?;
        let count = prior.len();
        if count > 0 {
            self.undo.push_back(prior);
            if self.undo.len() > 30 {
                self.undo.pop_front();
            }
        }
        Ok(count)
    }

    pub fn mark_scope_read(&mut self, query: &ArticleQuery) -> Result<usize> {
        let (filter, values) = Self::query_filter(query);
        let ids=self.conn.prepare(&format!("SELECT a.id FROM articles a JOIN feeds f ON f.id=a.feed_id{filter} AND a.is_read=0")).map_err(err)?
            .query_map(params_from_iter(values),|r|r.get::<_,i64>(0)).map_err(err)?
            .collect::<std::result::Result<Vec<_>,_>>().map_err(err)?;
        self.set_article_state(&ids, Some(true), None)
    }

    pub fn undo(&mut self) -> Result<usize> {
        let Some(batch) = self.undo.back() else {
            return Ok(0);
        };
        let tx = self.conn.transaction().map_err(err)?;
        let mut changed = 0;
        for state in batch {
            changed += tx
                .execute(
                    "UPDATE articles SET is_read=?,is_saved=? WHERE id=?",
                    params![state.is_read, state.is_saved, state.id],
                )
                .map_err(err)?;
        }
        tx.commit().map_err(err)?;
        self.undo.pop_back();
        Ok(changed)
    }

    pub fn set_progress(&self, id: i64, progress: f64) -> Result<()> {
        if !progress.is_finite() {
            return Err("Reading position must be a finite number.".into());
        }
        self.conn
            .execute(
                "UPDATE articles SET reading_progress=? WHERE id=?",
                params![progress.clamp(0., 1.), id],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn set_content(&self, id: i64, content: &str, full: bool) -> Result<()> {
        let existing = self.article(id)?;
        let plain = if full {
            searchable_text(&existing.content, Some(content))
        } else {
            searchable_text(content, existing.full_content.as_deref())
        };
        let sql = if full {
            "UPDATE articles SET full_content=?,search_text=? WHERE id=?"
        } else {
            "UPDATE articles SET content=?,search_text=? WHERE id=?"
        };
        self.conn
            .execute(sql, params![content, plain, id])
            .map_err(err)?;
        Ok(())
    }

    pub fn cached_translations(
        &self,
        source: &str,
        target: &str,
        items: &[(i64, String)],
    ) -> Result<Vec<Option<String>>> {
        if items.is_empty()
            || !self
                .conn
                .table_exists(None, "article_translations")
                .map_err(err)?
        {
            return Ok(vec![None; items.len()]);
        }
        // A repeated title, summary, or paragraph can use a result from another
        // article. Give that result its own owner before the first article goes away.
        let mut lookup = self
            .conn
            .prepare(
                "SELECT article_id,translated FROM article_translations
             WHERE digest=?1 AND EXISTS(SELECT 1 FROM articles WHERE id=?2)
             ORDER BY article_id=?2 DESC LIMIT 1",
            )
            .map_err(err)?;
        let mut results = Vec::with_capacity(items.len());
        let mut shared = Vec::new();
        for (index, (id, original)) in items.iter().enumerate() {
            let key = translation_key(source, target, original);
            let row = lookup
                .query_row(params![key, id], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })
                .optional()
                .map_err(err)?;
            results.push(row.map(|(owner, translated)| {
                if owner != *id {
                    shared.push((*id, key, index));
                }
                translated
            }));
        }
        drop(lookup);
        if !shared.is_empty() {
            self.write_translations(
                shared.into_iter().map(|(id, key, index)| {
                    (id, key, results[index].as_deref().unwrap_or_default())
                }),
            )?;
        }
        Ok(results)
    }

    pub fn cache_translations(
        &mut self,
        source: &str,
        target: &str,
        items: &[(i64, String, String)],
    ) -> Result<()> {
        if items.is_empty() {
            return Ok(());
        }
        self.write_translations(items.iter().map(|(id, original, translated)| {
            (
                *id,
                translation_key(source, target, original),
                translated.as_str(),
            )
        }))
    }

    fn write_translations<'a>(
        &self,
        rows: impl Iterator<Item = (i64, [u8; 32], &'a str)>,
    ) -> Result<()> {
        let tx = self.conn.unchecked_transaction().map_err(err)?;
        tx.execute_batch(TRANSLATION_SCHEMA).map_err(err)?;
        {
            // A translation may complete after its article was removed. Skip the
            // vanished owner without discarding results for other articles.
            let mut insert = tx
                .prepare(
                    "INSERT OR REPLACE INTO article_translations(article_id,digest,translated)
                 SELECT id,?2,?3 FROM articles WHERE id=?1",
                )
                .map_err(err)?;
            for (id, key, translated) in rows {
                if translated.len() <= MAX_TRANSLATED_BYTES && !translated.trim().is_empty() {
                    insert.execute(params![id, key, translated]).map_err(err)?;
                }
            }
        }
        // Row IDs advance with inserts. This indexed range deletion caps the cache
        // without scanning every translated paragraph on each incoming batch.
        tx.execute(
            "DELETE FROM article_translations
             WHERE id <= (SELECT max(id) FROM article_translations) - ?",
            [MAX_TRANSLATIONS],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    pub fn clear_translations(&self) -> Result<()> {
        if self
            .conn
            .table_exists(None, "article_translations")
            .map_err(err)?
        {
            self.conn
                .execute("DELETE FROM article_translations", [])
                .map_err(err)?;
        }
        Ok(())
    }

    pub fn create_folder(&self, name: &str) -> Result<i64> {
        let name = valid_name(name)?;
        self.conn
            .execute(
                "INSERT INTO folders(name) VALUES(?) ON CONFLICT(name) DO NOTHING",
                [name],
            )
            .map_err(err)?;
        self.conn
            .query_row(
                "SELECT id FROM folders WHERE name=? COLLATE NOCASE",
                [name],
                |r| r.get(0),
            )
            .map_err(err)
    }

    pub fn rename_folder(&self, id: i64, name: &str) -> Result<()> {
        let name = valid_name(name)?;
        self.conn
            .execute("UPDATE folders SET name=? WHERE id=?", params![name, id])
            .map_err(|_| "A folder with this name already exists.".to_string())?;
        Ok(())
    }

    pub fn delete_folder(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM folders WHERE id=?", [id])
            .map_err(err)?;
        Ok(())
    }

    pub fn update_feed(&self, id: i64, title: &str, folder_id: Option<i64>) -> Result<()> {
        self.conn
            .execute(
                "UPDATE feeds SET title=?,folder_id=? WHERE id=?",
                params![valid_name(title)?, folder_id, id],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn delete_feed(&mut self, id: i64) -> Result<()> {
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute("UPDATE feeds SET active=0,folder_id=NULL WHERE id=?", [id])
            .map_err(err)?;
        tx.execute("DELETE FROM articles WHERE feed_id=? AND is_saved=0", [id])
            .map_err(err)?;
        tx.commit().map_err(err)?;
        self.undo.clear();
        Ok(())
    }

    pub fn get_settings(&self) -> Result<HashMap<String, String>> {
        self.conn
            .prepare("SELECT key,value FROM settings")
            .map_err(err)?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(err)?
            .collect::<std::result::Result<HashMap<_, _>, _>>()
            .map_err(err)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        if key.is_empty() || key.len() > 100 || value.len() > 100_000 {
            return Err("This preference is too large to save.".into());
        }
        self.conn.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,value]).map_err(err)?;
        Ok(())
    }

    pub fn export_opml(&self) -> Result<String> {
        let lib = self.library()?;
        let mut xml=String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\"><head><title>Still subscriptions</title></head><body>\n");
        for folder in &lib.folders {
            xml.push_str(&format!(
                "  <outline text=\"{}\" title=\"{}\">\n",
                escape_xml(&folder.name),
                escape_xml(&folder.name)
            ));
            for feed in lib.feeds.iter().filter(|f| f.folder_id == Some(folder.id)) {
                write_outline(&mut xml, feed);
            }
            xml.push_str("  </outline>\n");
        }
        for feed in lib.feeds.iter().filter(|f| f.folder_id.is_none()) {
            write_outline(&mut xml, feed);
        }
        xml.push_str("</body></opml>\n");
        Ok(xml)
    }

    pub fn backup(&self, path: &Path) -> Result<()> {
        // Back up to a sibling temporary file, then atomically rename. A failed
        // export never truncates a previously good user backup.
        if let Some(current) = self.conn.path() {
            if std::fs::canonicalize(path)
                .ok()
                .is_some_and(|p| std::fs::canonicalize(current).ok() == Some(p))
            {
                return Err("Choose a location other than the active library.".into());
            }
        }
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(err)?
            .as_nanos();
        let temp = parent.join(format!(".still-backup-{}-{stamp}.tmp", std::process::id()));
        let result = (|| {
            let mut destination = Connection::open(&temp).map_err(err)?;
            {
                let backup = Backup::new(&self.conn, &mut destination).map_err(err)?;
                backup
                    .run_to_completion(128, StdDuration::from_millis(5), None)
                    .map_err(err)?;
            }
            destination.close().map_err(|(_, e)| err(e))?;
            std::fs::File::open(&temp)
                .map_err(err)?
                .sync_all()
                .map_err(err)?;
            std::fs::rename(&temp, path).map_err(err)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result
    }

    pub fn restore(&mut self, path: &Path) -> Result<()> {
        if let Some(current) = self.conn.path() {
            if std::fs::canonicalize(path)
                .ok()
                .is_some_and(|p| std::fs::canonicalize(current).ok() == Some(p))
            {
                return Err("The selected file is already your active library.".into());
            }
        }
        let source =
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|_| {
                "Cannot open this backup. Choose a Still .sqlite backup file.".to_string()
            })?;
        let version: i64 = source
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(err)?;
        let id: i64 = source
            .pragma_query_value(None, "application_id", |r| r.get(0))
            .map_err(err)?;
        if id != APPLICATION_ID || version != SCHEMA_VERSION {
            return Err(
                "This is not a compatible Still backup. Your library has not been changed.".into(),
            );
        }
        let integrity: String = source
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .map_err(err)?;
        if integrity != "ok" {
            return Err("This backup is damaged. Your library has not been changed.".into());
        }
        let foreign_errors: bool = source
            .prepare("PRAGMA foreign_key_check")
            .map_err(err)?
            .exists([])
            .map_err(err)?;
        if foreign_errors {
            return Err("This backup contains broken article references. Your library has not been changed.".into());
        }
        // Verify every required column before touching the current connection.
        source.prepare("SELECT f.id,f.url,f.site_url,f.title,f.description,f.folder_id,f.active,f.last_checked,f.error,f.etag,f.modified,a.id,a.feed_id,a.guid,a.title,a.url,a.author,a.published_at,a.received_at,a.summary,a.content,a.full_content,a.search_text,a.is_read,a.is_saved,a.reading_progress FROM feeds f LEFT JOIN articles a ON a.feed_id=f.id").map_err(err)?;
        source.prepare("SELECT id,name FROM folders").map_err(err)?;
        source
            .prepare("SELECT key,value FROM settings")
            .map_err(err)?;
        source
            .prepare("SELECT feed_id,guid,url FROM article_tombstones")
            .map_err(err)?;
        source
            .prepare("SELECT rowid,title,author,summary,search_text FROM articles_fts")
            .map_err(err)?;
        if source
            .table_exists(None, "article_translations")
            .map_err(err)?
        {
            source
                .prepare("SELECT id,article_id,digest,translated FROM article_translations")
                .map_err(err)?;
        }
        // SQLite's backup API holds a destination write transaction until done;
        // an interrupted or failed copy rolls back rather than partially restoring.
        {
            let backup = Backup::new(&source, &mut self.conn).map_err(err)?;
            backup
                .run_to_completion(128, StdDuration::from_millis(5), None)
                .map_err(err)?;
        }
        self.undo.clear();
        Ok(())
    }

    pub fn cleanup(&mut self, days: i64) -> Result<usize> {
        if days < 1 || days > 36500 {
            return Err("Keep at least one day of read articles.".into());
        }
        let cutoff = (Utc::now() - Duration::days(days))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute("INSERT OR IGNORE INTO article_tombstones(feed_id,guid,url)
            SELECT feed_id,guid,url FROM articles WHERE is_read=1 AND is_saved=0 AND published_at<?",params![cutoff]).map_err(err)?;
        let count = tx
            .execute(
                "DELETE FROM articles WHERE is_read=1 AND is_saved=0 AND published_at<?",
                params![cutoff],
            )
            .map_err(err)?;
        tx.commit().map_err(err)?;
        if count > 0 {
            self.undo.clear();
            self.conn
                .execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
                .map_err(err)?;
        }
        Ok(count)
    }
}

fn escape_xml(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn write_outline(xml: &mut String, feed: &Feed) {
    xml.push_str(&format!(
        "    <outline type=\"rss\" text=\"{}\" title=\"{}\" xmlUrl=\"{}\" htmlUrl=\"{}\"/>\n",
        escape_xml(&feed.title),
        escape_xml(&feed.title),
        escape_xml(&feed.url),
        escape_xml(&feed.site_url)
    ));
}

pub fn parse_opml(xml: &str) -> Result<Vec<(String, Option<String>)>> {
    if xml.len() > 10 * 1024 * 1024 {
        return Err("This OPML file is larger than 10 MB.".into());
    }
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut stack: Vec<Option<String>> = Vec::new();
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let mut saw_opml = false;
    let mut depth = 0usize;
    let mut saw_root = false;
    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("Could not read OPML: {e}"))?;
        match &event {
            Event::Start(tag) | Event::Empty(tag) => {
                if depth == 0 {
                    if saw_root || tag.name().as_ref() != b"opml" {
                        return Err("This file must contain one OPML document.".into());
                    }
                    saw_root = true;
                }
                if matches!(&event, Event::Start(_)) {
                    depth += 1;
                }
            }
            Event::End(_) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    "The OPML document has an unexpected closing tag.".to_string()
                })?;
            }
            Event::Text(value) if depth == 0 && !value.iter().all(u8::is_ascii_whitespace) => {
                return Err("Unexpected text outside the OPML document.".into())
            }
            Event::Eof if depth != 0 => {
                return Err(
                    "The OPML document is incomplete. No subscriptions were imported.".into(),
                )
            }
            _ => {}
        }
        match event {
            Event::Start(tag) | Event::Empty(tag) if tag.name().as_ref() == b"opml" => {
                saw_opml = true;
            }
            event @ (Event::Start(_) | Event::Empty(_)) => {
                let (tag, opening) = match event {
                    Event::Start(tag) => (tag, true),
                    Event::Empty(tag) => (tag, false),
                    _ => unreachable!(),
                };
                if tag.name().as_ref() != b"outline" {
                    continue;
                }
                if stack.len() >= 64 {
                    return Err("OPML folders are nested too deeply.".into());
                }
                let mut attrs = HashMap::new();
                for attr in tag.attributes() {
                    let attr = attr.map_err(|e| format!("Invalid OPML attribute: {e}"))?;
                    attrs.insert(
                        String::from_utf8_lossy(attr.key.as_ref()).to_ascii_lowercase(),
                        attr.decode_and_unescape_value(reader.decoder())
                            .map_err(err)?
                            .to_string(),
                    );
                }
                let mut folder = stack.iter().rev().find_map(Clone::clone);
                if let Some(url) = attrs.get("xmlurl") {
                    let url = canonical_url(url)?;
                    if seen.insert(url.clone()) {
                        result.push((url, folder.clone()));
                    }
                    if result.len() > 10_000 {
                        return Err("Import at most 10,000 feeds at a time.".into());
                    }
                } else if let Some(name) = attrs
                    .get("text")
                    .or_else(|| attrs.get("title"))
                    .filter(|n| !n.trim().is_empty())
                {
                    folder = Some(name.trim().chars().take(160).collect());
                }
                if opening {
                    stack.push(folder);
                }
            }
            Event::End(tag) if tag.name().as_ref() == b"outline" => {
                stack.pop();
            }
            Event::DocType(_) => {
                return Err("OPML files with document type declarations are not supported.".into())
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !saw_opml {
        return Err("This file is not an OPML subscription list.".into());
    }
    if result.is_empty() {
        return Err("No feed subscriptions were found in this OPML file.".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store() -> Store {
        Store::open(Path::new(":memory:")).unwrap()
    }
    fn preview() -> FeedPreview {
        FeedPreview {
            url: "https://example.com/feed".into(),
            site_url: "https://example.com/".into(),
            title: "Example & Co".into(),
            description: "A test feed".into(),
            articles: vec![
                ParsedArticle {
                    guid: "first".into(),
                    title: "SQLite and gardens".into(),
                    url: "https://example.com/first".into(),
                    author: "A writer".into(),
                    published_at: "2020-01-01T00:00:00Z".into(),
                    content: "<p>Hydrangeas flourish.</p>".into(),
                    summary: "Planting notes".into(),
                },
                ParsedArticle {
                    guid: "second".into(),
                    title: "Winter walks".into(),
                    url: "https://example.com/second".into(),
                    author: "A writer".into(),
                    published_at: "2020-01-02T00:00:00Z".into(),
                    content: "<p>Quiet snowy trails.</p>".into(),
                    summary: "Outside".into(),
                },
            ],
        }
    }
    fn temp_path(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "still-{label}-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn translation_cache_preserves_order_language_pair_and_exact_source() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        let items = vec![
            (id, "第一段".into()),
            (id, "第一段！".into()),
            (id, "新闻".into()),
            (id, "第一段".into()),
        ];
        db.cache_translations(
            "zh-Hans",
            "en",
            &[
                (id, "新闻".into(), "News".into()),
                (id, "第一段".into(), "First paragraph".into()),
            ],
        )
        .unwrap();
        assert_eq!(
            db.cached_translations("zh-Hans", "en", &items).unwrap(),
            [
                Some("First paragraph".into()),
                None,
                Some("News".into()),
                Some("First paragraph".into())
            ]
        );
        for (source, target) in [("zh-Hans", "ko"), ("ko", "en"), ("en", "zh-Hans")] {
            assert_eq!(
                db.cached_translations(source, target, &items).unwrap(),
                vec![None; 4]
            );
        }
        db.clear_translations().unwrap();
        assert_eq!(
            db.cached_translations("zh-Hans", "en", &items).unwrap(),
            vec![None; 4]
        );
        assert_eq!(db.library().unwrap().article_count, 2);
    }

    #[test]
    fn translations_follow_article_cleanup_and_saved_articles_after_unsubscribe() {
        let mut db = store();
        let feed = db.subscribe(&preview(), None).unwrap();
        let articles = db.list_articles(&ArticleQuery::default()).unwrap();
        let (deleted, saved) = (articles[0].id, articles[1].id);
        db.set_article_state(&[deleted], Some(true), None).unwrap();
        db.set_article_state(&[saved], None, Some(true)).unwrap();
        db.cache_translations("ko", "en", &[(deleted, "책".into(), "Book".into())])
            .unwrap();
        let lookup = [(deleted, "책".into()), (saved, "책".into())];
        assert_eq!(
            db.cached_translations("ko", "en", &lookup).unwrap(),
            [Some("Book".into()), Some("Book".into())]
        );
        assert_eq!(db.cleanup(30).unwrap(), 1);
        db.delete_feed(feed).unwrap();
        assert_eq!(
            db.cached_translations("ko", "en", &lookup).unwrap(),
            [None, Some("Book".into())]
        );
        // A late completion for a vanished article cannot resurrect its data.
        db.cache_translations(
            "ko",
            "en",
            &[
                (deleted, "책".into(), "Stale".into()),
                (saved, "공원".into(), "Park".into()),
            ],
        )
        .unwrap();
        let owners: (i64, i64, i64) = db
            .conn
            .query_row(
                "SELECT count(*),min(article_id),max(article_id) FROM article_translations",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(owners, (2, saved, saved));
        db.set_article_state(&[saved], Some(true), Some(false))
            .unwrap();
        assert_eq!(db.cleanup(30).unwrap(), 1);
        assert_eq!(
            db.conn
                .query_row("SELECT count(*) FROM article_translations", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn translation_cache_survives_backup_and_legacy_restore_can_translate_again() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        let before = temp_path("legacy");
        let after = temp_path("translation");
        db.backup(&before).unwrap();
        let items = [(id, "한국어".into())];
        let writes = [(id, "한국어".into(), "Korean".into())];
        db.cache_translations("ko", "en", &writes).unwrap();
        db.backup(&after).unwrap();
        db.restore(&before).unwrap();
        db.clear_translations().unwrap();
        assert_eq!(db.cached_translations("ko", "en", &items).unwrap(), [None]);
        db.cache_translations("ko", "en", &writes).unwrap();
        assert_eq!(
            db.cached_translations("ko", "en", &items).unwrap(),
            [Some("Korean".into())]
        );
        db.clear_translations().unwrap();
        db.restore(&after).unwrap();
        assert_eq!(
            db.cached_translations("ko", "en", &items).unwrap(),
            [Some("Korean".into())]
        );
        for file in [before, after] {
            let _ = std::fs::remove_file(file);
        }
    }

    #[test]
    fn translation_cache_bounds_entries_and_skips_oversized_or_blank_results() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        let rows = (0..=MAX_TRANSLATIONS)
            .map(|n| (id, format!("新闻{n}"), format!("News {n}")))
            .collect::<Vec<_>>();
        db.cache_translations("zh-Hans", "en", &rows).unwrap();
        db.cache_translations(
            "zh-Hans",
            "en",
            &[
                (id, "过长".into(), "x".repeat(MAX_TRANSLATED_BYTES + 1)),
                (id, "空".into(), " ".into()),
            ],
        )
        .unwrap();
        assert_eq!(
            db.cached_translations(
                "zh-Hans",
                "en",
                &[
                    (id, "新闻0".into()),
                    (id, "新闻1".into()),
                    (id, format!("新闻{MAX_TRANSLATIONS}")),
                    (id, "过长".into()),
                    (id, "空".into())
                ]
            )
            .unwrap(),
            [
                None,
                Some("News 1".into()),
                Some(format!("News {MAX_TRANSLATIONS}")),
                None,
                None
            ]
        );
    }

    #[test]
    fn refresh_deduplicates_guid_or_url_and_preserves_reader_state() {
        let mut db = store();
        let mut feed = preview();
        let id = db.subscribe(&feed, None).unwrap();
        let article = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        db.set_article_state(&[article], Some(true), Some(true))
            .unwrap();
        db.set_progress(article, 0.63).unwrap();
        db.set_content(article, "<p>Full original article.</p>", true)
            .unwrap();
        feed.articles[1].guid = "publisher-changed-guid".into();
        feed.articles[1].title = "Winter walks, edited".into();
        assert_eq!(
            db.ingest(
                id,
                &FetchResult {
                    preview: Some(feed),
                    etag: Some("v2".into()),
                    modified: None
                }
            )
            .unwrap(),
            0
        );
        let current = db.article(article).unwrap();
        assert!(current.summary.is_saved && current.summary.is_read);
        assert_eq!(current.summary.reading_progress, 0.63);
        assert!(current.full_content.unwrap().contains("Full original"));
        assert_eq!(db.library().unwrap().article_count, 2);
    }
    #[test]
    fn scoped_bulk_read_ignores_pagination_and_undo_restores_batch() {
        let mut db = store();
        let folder = db.create_folder("Design").unwrap();
        db.subscribe(&preview(), Some(folder)).unwrap();
        let q = ArticleQuery {
            folder_id: Some(folder),
            limit: 1,
            ..Default::default()
        };
        assert_eq!(db.mark_scope_read(&q).unwrap(), 2);
        assert_eq!(db.library().unwrap().unread_count, 0);
        assert_eq!(db.undo().unwrap(), 2);
        assert_eq!(db.library().unwrap().unread_count, 2);
    }

    #[test]
    fn keyset_pagination_keeps_unseen_unread_articles_during_changes() {
        let mut db = store();
        let mut feed = preview();
        let feed_id = db.subscribe(&feed, None).unwrap();
        let first = db
            .list_articles(&ArticleQuery {
                unread_only: true,
                limit: 1,
                ..Default::default()
            })
            .unwrap()
            .remove(0);
        db.set_article_state(&[first.id], Some(true), None).unwrap();
        let mut newest = feed.articles[0].clone();
        newest.guid = "newest".into();
        newest.url = "https://example.com/newest".into();
        newest.published_at = "2025-01-01T00:00:00Z".into();
        feed.articles.push(newest);
        db.ingest(
            feed_id,
            &FetchResult {
                preview: Some(feed),
                etag: None,
                modified: None,
            },
        )
        .unwrap();
        let cursor = ArticleQuery {
            unread_only: true,
            limit: 1,
            before_date: Some(first.published_at),
            before_id: Some(first.id),
            ..Default::default()
        };
        let next = db.list_articles(&cursor).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].title, "SQLite and gardens");
        // The bulk action applies to the whole view, not only the older page.
        assert_eq!(db.mark_scope_read(&cursor).unwrap(), 2);
        assert_eq!(db.library().unwrap().unread_count, 0);
    }
    #[test]
    fn full_content_is_searchable_and_search_punctuation_cannot_break_sql() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        db.set_content(id, "<p>A remarkable observatory beside the lake.</p>", true)
            .unwrap();
        let q = ArticleQuery {
            search: "observator".into(),
            ..Default::default()
        };
        assert_eq!(db.list_articles(&q).unwrap().len(), 1);
        for search in ["\"", "OR NEAR(foo)", "sun'\"", "* - :", "\"observatory\""] {
            db.list_articles(&ArticleQuery {
                search: search.into(),
                ..Default::default()
            })
            .unwrap();
        }
    }
    #[test]
    fn unsubscribe_retains_saved_articles_and_removes_feed_from_refresh() {
        let mut db = store();
        let feed = db.subscribe(&preview(), None).unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        db.set_article_state(&[id], None, Some(true)).unwrap();
        db.delete_feed(feed).unwrap();
        assert!(db.library().unwrap().feeds.is_empty());
        assert_eq!(db.library().unwrap().saved_count, 1);
        assert!(db.article(id).is_ok());
        assert_eq!(
            db.list_articles(&ArticleQuery {
                saved_only: true,
                ..Default::default()
            })
            .unwrap()
            .len(),
            1
        );
        assert_eq!(
            db.ingest(
                feed,
                &FetchResult {
                    preview: Some(preview()),
                    etag: None,
                    modified: None
                }
            )
            .unwrap(),
            0
        );
    }
    #[test]
    fn cleanup_keeps_saved_and_unread_articles() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        let articles = db.list_articles(&ArticleQuery::default()).unwrap();
        db.set_article_state(&[articles[0].id], Some(true), Some(true))
            .unwrap();
        db.set_article_state(&[articles[1].id], Some(true), None)
            .unwrap();
        db.conn
            .execute(
                "UPDATE articles SET received_at='2020-01-01T00:00:00.000Z'",
                [],
            )
            .unwrap();
        assert_eq!(db.cleanup(30).unwrap(), 1);
        assert!(db.article(articles[0].id).unwrap().summary.is_saved);
        assert_eq!(
            db.ingest(
                1,
                &FetchResult {
                    preview: Some(preview()),
                    etag: None,
                    modified: None
                }
            )
            .unwrap(),
            0
        );
        assert_eq!(db.library().unwrap().article_count, 1);
    }
    #[test]
    fn opml_roundtrip_preserves_folders_and_escapes_names() {
        let mut db = store();
        let folder = db.create_folder("Design & <things>").unwrap();
        db.subscribe(&preview(), Some(folder)).unwrap();
        let xml = db.export_opml().unwrap();
        assert!(xml.contains("&amp;"));
        assert_eq!(
            parse_opml(&xml).unwrap(),
            vec![(
                "https://example.com/feed".into(),
                Some("Design & <things>".into())
            )]
        );
        assert!(parse_opml("<html>not OPML</html>").is_err());
        assert!(parse_opml("<!DOCTYPE opml><opml/>").is_err());
        assert!(parse_opml("<opml><body><outline xmlUrl=\"https://example.com/feed\"/>").is_err());
    }
    #[test]
    fn backup_restores_everything_and_rejects_invalid_files_without_changes() {
        let mut db = store();
        db.subscribe(&preview(), None).unwrap();
        db.set_setting("theme", "dark").unwrap();
        let id = db.list_articles(&ArticleQuery::default()).unwrap()[0].id;
        db.set_article_state(&[id], Some(true), Some(true)).unwrap();
        db.set_content(id, "<p>data:image/png;base64,offline</p>", true)
            .unwrap();
        let path = temp_path("backup");
        db.backup(&path).unwrap();
        db.delete_feed(1).unwrap();
        db.restore(&path).unwrap();
        assert_eq!(db.library().unwrap().feeds.len(), 1);
        assert_eq!(db.library().unwrap().article_count, 2);
        assert_eq!(db.get_settings().unwrap().get("theme").unwrap(), "dark");
        assert!(db.article(id).unwrap().summary.is_saved);
        assert_eq!(db.undo().unwrap(), 0);
        let invalid = temp_path("invalid");
        std::fs::write(&invalid, "not SQLite").unwrap();
        assert!(db.restore(&invalid).is_err());
        assert_eq!(db.library().unwrap().article_count, 2);
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(invalid);
    }
    #[test]
    fn folder_deletion_keeps_feeds_and_invalid_progress_is_rejected() {
        let mut db = store();
        let folder = db.create_folder("Reading").unwrap();
        db.subscribe(&preview(), Some(folder)).unwrap();
        db.delete_folder(folder).unwrap();
        assert_eq!(db.library().unwrap().feeds[0].folder_id, None);
        assert!(db.set_progress(1, f64::NAN).is_err());
        assert!(db.create_folder("  ").is_err());
    }
}
