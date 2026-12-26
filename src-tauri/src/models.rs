use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Folder {
    pub id: i64,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Feed {
    pub id: i64,
    pub url: String,
    pub site_url: String,
    pub title: String,
    pub description: String,
    pub folder_id: Option<i64>,
    pub unread_count: i64,
    pub last_checked: Option<String>,
    pub error: Option<String>,
    pub etag: Option<String>,
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArticleSummary {
    pub id: i64,
    pub feed_id: i64,
    pub feed_title: String,
    pub title: String,
    pub url: String,
    pub author: String,
    pub published_at: String,
    pub summary: String,
    pub is_read: bool,
    pub is_saved: bool,
    pub reading_progress: f64,
    pub has_full_content: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Article {
    #[serde(flatten)]
    pub summary: ArticleSummary,
    pub content: String,
    pub full_content: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ArticleQuery {
    pub feed_id: Option<i64>,
    pub folder_id: Option<i64>,
    pub unread_only: bool,
    pub saved_only: bool,
    pub search: String,
    pub limit: i64,
    pub offset: i64,
    pub before_date: Option<String>,
    pub before_id: Option<i64>,
}

impl Default for ArticleQuery {
    fn default() -> Self {
        Self {
            feed_id: None,
            folder_id: None,
            unread_only: false,
            saved_only: false,
            search: String::new(),
            limit: 100,
            offset: 0,
            before_date: None,
            before_id: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Library {
    pub feeds: Vec<Feed>,
    pub folders: Vec<Folder>,
    pub unread_count: i64,
    pub saved_count: i64,
    pub article_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedPreview {
    pub url: String,
    pub site_url: String,
    pub title: String,
    pub description: String,
    pub articles: Vec<ParsedArticle>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedArticle {
    pub guid: String,
    pub title: String,
    pub url: String,
    pub author: String,
    pub published_at: String,
    pub content: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchResult {
    pub preview: Option<FeedPreview>,
    pub etag: Option<String>,
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedArticle {
    pub content: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoResult {
    pub changed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RefreshReport {
    pub added: usize,
    pub checked: usize,
    pub errors: Vec<String>,
}
