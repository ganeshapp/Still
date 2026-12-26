# Still — implementation contract

macOS-only local RSS reader. Rust + Tauri 2 + vanilla TypeScript/HTML/CSS + SQLite. No npm package manager or bundled JS runtime. Deno checks TypeScript; installed Node's built-in type eraser produces browser ES modules without downloading packages. A pinned, vendored KaTeX ES module converts TeX to native MathML at display time. App name Still, bundle ID com.still.reader.

All serializable Rust structs use snake_case JSON keys. IDs i64/numbers. Dates RFC3339 strings. Result errors are human-readable strings.

## Rust models

```text

Folder { id, name }
Feed { id, url, site_url, title, description, folder_id: Option<i64>, unread_count: i64, last_checked: Option<String>, error: Option<String>, etag: Option<String>, modified: Option<String> }
ArticleSummary { id, feed_id, feed_title, title, url, author, published_at, summary, is_read: bool, is_saved: bool, reading_progress: f64, has_full_content: bool }
Article { all ArticleSummary fields flattened, content: String, full_content: Option<String> }
ArticleQuery { feed_id: Option<i64>, folder_id: Option<i64>, unread_only: bool, saved_only: bool, search: String, limit: i64, offset: i64, before_date: Option<String>, before_id: Option<i64> } (keyset cursor only affects list pagination, never bulk actions)
Library { feeds: Vec<Feed>, folders: Vec<Folder>, unread_count: i64, saved_count: i64, article_count: i64 }
FeedPreview { url, site_url, title, description, articles: Vec<ParsedArticle> }
ParsedArticle { guid, title, url, author, published_at, content, summary } all String
FetchResult { preview: Option<FeedPreview>, etag: Option<String>, modified: Option<String> } preview None = 304
ExtractedArticle { content: String, title: String }
UndoResult { changed: usize }
RefreshReport { added: usize, checked: usize, errors: Vec<String> }
```

## Database interface

Store::open(path: &Path) -> Result<Store,String>. Store holds SQLite connection; used behind Mutex in app state.

```text
library(&self)->Result<Library,String>
list_articles(&self, query: &ArticleQuery)->Result<Vec<ArticleSummary>,String>
article(&self,id:i64)->Result<Article,String>
subscribe(&mut self, preview:&FeedPreview, folder_id:Option<i64>)->Result<i64,String> (deduplicate URL)
ingest(&mut self, feed_id:i64, fetched:&FetchResult)->Result<usize,String> (preserve read/save/progress, dedup GUID/link)
record_feed_error(&self, feed_id:i64,error:&str)->Result<(),String>
set_article_state(&mut self, ids:&[i64], is_read:Option<bool>, is_saved:Option<bool>)->Result<usize,String> (undo batch)
mark_scope_read(&mut self, query:&ArticleQuery)->Result<usize,String> (all matched, ignore limit/offset)
undo(&mut self)->Result<usize,String> (undo last state batch; stack)
set_progress(&self,id:i64,progress:f64)->Result<(),String>
set_content(&self,id:i64,content:&str,full:bool)->Result<(),String> (FTS searchable full content)
create_folder(&self,name:&str)->Result<i64,String>
rename_folder(&self,id:i64,name:&str)->Result<(),String>
delete_folder(&self,id:i64)->Result<(),String> (keep feeds)
update_feed(&self,id:i64,title:&str,folder_id:Option<i64>)->Result<(),String>
delete_feed(&mut self,id:i64)->Result<(),String> (retain saved articles in archived feed; unsubscribe from refresh; design DB accordingly)
get_settings(&self)->Result<HashMap<String,String>,String>
set_setting(&self,key:&str,value:&str)->Result<(),String>
export_opml(&self)->Result<String,String>
parse_opml(xml:&str)->Result<Vec<(String,Option<String>)>,String> static free function (URL, optional folder name)
backup(&self,path:&Path)->Result<(),String> complete SQLite consistent backup
restore(&mut self,path:&Path)->Result<(),String> validated SQLite backup restore atomically, no destructive partial restore; schema check; clear undo
cleanup(&mut self,days:i64)->Result<usize,String> removes old read unsaved articles; saved always survive
```

## Network interface

```text
Network::new()->Result<Network,String>, Clone with reusable reqwest Client.
discover(&self,input:&str)->Result<Vec<FeedPreview>,String> HTTP/S feed or website discovery with common endpoint fallback.
fetch_feed(&self,url:&str,etag:Option<&str>,modified:Option<&str>)->Result<FetchResult,String> conditional, bounded response, timeout, useful errors; feed-rs RSS/Atom/JSON.
extract(&self,url:&str)->Result<ExtractedArticle,String> local extraction and sanitized absolute links; embed/cache images if practical.
cache_images(&self,html:&str,base:&str)->Result<String,String> safe inline data images for offline reader. Must bound size/time. Remove unsafe protocols and tracking scripts.
pub fn sanitize_html(html:&str,base:&str)->String for sanitized feed/article content.
```

## Tauri commands

```text
get_library -> Library
get_articles {query: ArticleQuery} -> ArticleSummary[]
get_article {id} -> Article
discover_feeds {url} -> FeedPreview[]
subscribe {url, folderId: number|null} -> number
refresh_feeds {feedId: number|null} -> RefreshReport
set_article_state {ids: number[], isRead: boolean|null, isSaved: boolean|null} -> number
mark_scope_read {query} -> number
undo -> number
set_progress {id, progress} -> void
extract_article {id} -> Article
cache_article {id} -> Article
create_folder {name} -> number
rename_folder {id,name} -> void
delete_folder {id} -> void
update_feed {id,title,folderId} -> void
delete_feed {id} -> void
get_settings -> Record<string,string>
set_setting {key,value} -> void
export_opml -> boolean (native save dialog; false cancel)
import_opml -> { imported:number, errors:string[] } (native open dialog)
create_backup -> boolean (native save dialog)
restore_backup -> boolean (native open dialog; frontend confirmation first)
cleanup_cache {days} -> number
open_external {url} -> void (only http/https)
local_translation {request} -> translation response
```

## On-device translation

The command accepts `action` with optional `source`, `target`, `texts`, `articleIds`, `job`, and `allowDownload`. The embedded `packs.json` lists the only allowed sources and files. Chinese (`zh-Hans`) and Korean (`ko`) translate into English (`en`). The UI ignores obsolete target preferences. `languages` returns source labels and sizes. `detect` counts scripts locally. `status` returns installed, supported or unsupported. `prepare` requires explicit permission and accepts no URL. A `translation-download` event carries the job, source, phase, received bytes and total. `remove` unloads and deletes only that pack. `cancel` stops the matching job.

The downloader streams to a temporary file, checks the pinned length and SHA-256, extracts only listed members into a staging directory, verifies each digest and renames the directory into place. No code or tokenizer pickles are extracted. `translate` never downloads. A dedicated worker loads a verified bilingual CTranslate2 model and its SentencePiece tokenizer, returns plain text in input order and unloads after three idle minutes. A model switch closes the old handle first.

The reader translates text nodes after sanitization and math rendering. Each `lookup` or `translate` text has one owning article ID. Cached results are keyed by model generation, source, target and exact original text. Restore and clear invalidate pending cache writes. `translation.mode` defaults to `translated` and `translation.behavior` to `ask`. A `translation.feed.<id>` override can set `always`, `never` or `ask`. Automatic feeds translate visible and nearby list entries with installed pairs. Search indexes the original article.

## Frontend

The interface invokes `window.__TAURI__.core.invoke`. Test fixtures stay in `tests/` and the production app uses the native backend.

The files in `src/` and `index.html` implement theme and reading controls, folder and feed management, onboarding, settings, subscriptions, import, export and backups. The interface supports scoped bulk read with undo, incremental paging, a new items banner, debounced search, keyboard shortcuts, focus management and session restoration.

The article frame uses `allow-same-origin` for parent DOM access and `allow-scripts` because WebKit otherwise suppresses Still’s own click, key and scroll listeners. The trusted `srcdoc` shell establishes `script-src 'none'` before Still inserts sanitized article nodes. Publisher scripts and inline event handlers must remain blocked. The sandbox denies popups, forms and top navigation. Only embedded data images are allowed. Web links route to the default browser via `open_external`. Only a matching fragment in the current article scrolls the reader. Command-click and middle-click request an external open.

`ui.palette` stores a color identifier. Invalid or missing values fall back to Sage. `ui.theme` selects light, dark or system appearance independently. The window and article must use the same colors without reloading the article.

Use textContent or escaped values for feed titles and descriptions. Settings stored via backend; article progress persisted, restore selected article/source and scroll position. Automatically cache article images on open without resetting current scroll. Don’t reorder article list during background refresh; show button for new items.

Math rendering runs only after publisher HTML sanitization, replacing explicit TeX text with locally generated MathML. `trust: false`, bounded expansion/size/article limits, isolated macros, and a generated-MathML tag/attribute allowlist are required. Keep the iframe's existing sandbox and CSP. Skip code/preformatted text; never execute the publisher's renderer. Failed formulas must remain readable as source notation.
