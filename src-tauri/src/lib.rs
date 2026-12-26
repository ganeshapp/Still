pub mod db;
pub mod feed;
pub mod models;
mod translation;

use db::Store;
use feed::Network;
use futures::{stream, StreamExt};
use models::*;
use serde::Serialize;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager, State};

#[derive(Clone)]
pub struct AppState {
    store: Arc<Mutex<Store>>,
    network: Network,
    refreshing: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    translation_epoch: Arc<AtomicU64>,
    translator: Arc<translation::Translator>,
    library_path: PathBuf,
}

async fn database_generation<T: Send + 'static>(
    state: &AppState,
    generation: u64,
    f: impl FnOnce(&mut Store) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let current = state.generation.clone();
    database(state, move |db| {
        if current.load(Ordering::Acquire) != generation {
            return Err(
                "The library was restored while this download was running. Please try again."
                    .into(),
            );
        }
        f(db)
    })
    .await
}

async fn database<T: Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&mut Store) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = store
            .lock()
            .map_err(|_| "The library is unavailable. Please restart Still.".to_string())?;
        f(&mut guard)
    })
    .await
    .map_err(|e| format!("Library task failed: {e}"))?
}

#[tauri::command]
async fn get_library(state: State<'_, AppState>) -> Result<Library, String> {
    database(&state, |db| db.library()).await
}
#[tauri::command]
async fn get_articles(
    state: State<'_, AppState>,
    query: ArticleQuery,
) -> Result<Vec<ArticleSummary>, String> {
    database(&state, move |db| db.list_articles(&query)).await
}
#[tauri::command]
async fn get_article(state: State<'_, AppState>, id: i64) -> Result<Article, String> {
    database(&state, move |db| db.article(id)).await
}
#[tauri::command]
async fn discover_feeds(
    state: State<'_, AppState>,
    url: String,
) -> Result<Vec<FeedPreview>, String> {
    let mut previews = state.network.discover(&url).await?;
    for preview in &mut previews {
        preview.articles.truncate(8);
        for article in &mut preview.articles {
            article.content.clear();
        }
    }
    Ok(previews)
}
#[tauri::command]
async fn subscribe(
    state: State<'_, AppState>,
    url: String,
    folder_id: Option<i64>,
) -> Result<i64, String> {
    let generation = state.generation.load(Ordering::Acquire);
    let fetched = state.network.fetch_feed(&url, None, None).await?;
    let preview = fetched
        .preview
        .ok_or("The server returned an empty feed.")?;
    database_generation(&state, generation, move |db| {
        db.subscribe(&preview, folder_id)
    })
    .await
}

struct RefreshGuard(Arc<AtomicBool>);
impl Drop for RefreshGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[tauri::command]
async fn refresh_feeds(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    feed_id: Option<i64>,
) -> Result<RefreshReport, String> {
    if state.refreshing.swap(true, Ordering::AcqRel) {
        return Err("Your feeds are already refreshing.".into());
    }
    let _guard = RefreshGuard(state.refreshing.clone());
    let generation = state.generation.load(Ordering::Acquire);
    let feeds = database(&state, |db| Ok(db.library()?.feeds)).await?;
    let selected: Vec<_> = feeds
        .into_iter()
        .filter(|f| feed_id.is_none_or(|id| id == f.id))
        .collect();
    let count = selected.len();
    let state_owned = state.inner().clone();
    let mut work = stream::iter(selected.into_iter().map(|f| {
        let state = state_owned.clone();
        async move {
            match state
                .network
                .fetch_feed(&f.url, f.etag.as_deref(), f.modified.as_deref())
                .await
            {
                Ok(result) => {
                    database_generation(&state, generation, move |db| db.ingest(f.id, &result))
                        .await
                }
                Err(error) => {
                    let stored = error.clone();
                    database_generation(&state, generation, move |db| {
                        db.record_feed_error(f.id, &stored)
                    })
                    .await?;
                    Err(format!("{}: {}", f.title, error))
                }
            }
        }
    }))
    .buffer_unordered(4);
    let mut report = RefreshReport {
        added: 0,
        checked: count,
        errors: vec![],
    };
    let mut completed = 0;
    while let Some(result) = work.next().await {
        completed += 1;
        match result {
            Ok(n) => report.added += n,
            Err(e) => report.errors.push(e),
        }
        let _ = app.emit(
            "refresh-progress",
            serde_json::json!({"completed":completed,"total":count}),
        );
    }
    Ok(report)
}

async fn cache_one(state: &AppState, id: i64) -> Result<Article, String> {
    let generation = state.generation.load(Ordering::Acquire);
    let article = database(state, move |db| db.article(id)).await?;
    let full = article.full_content.is_some();
    let html = article
        .full_content
        .as_deref()
        .unwrap_or(&article.content)
        .to_owned();
    let content = state
        .network
        .cache_images(&html, &article.summary.url)
        .await?;
    database_generation(state, generation, move |db| {
        let current = db.article(id)?;
        if current.full_content.is_some() != full
            || current.full_content.as_deref().unwrap_or(&current.content) != html
        {
            return Ok(current);
        }
        db.set_content(id, &content, full)?;
        db.article(id)
    })
    .await
}

#[tauri::command]
async fn set_article_state(
    state: State<'_, AppState>,
    ids: Vec<i64>,
    is_read: Option<bool>,
    is_saved: Option<bool>,
) -> Result<usize, String> {
    let changed_ids = ids.clone();
    let count = database(&state, move |db| {
        db.set_article_state(&changed_ids, is_read, is_saved)
    })
    .await?;
    if is_saved == Some(true) {
        let owned = state.inner().clone();
        let generation = owned.generation.load(Ordering::Acquire);
        tauri::async_runtime::spawn(async move {
            for id in ids {
                if owned.generation.load(Ordering::Acquire) != generation {
                    break;
                }
                let _ = cache_one(&owned, id).await;
            }
        });
    }
    Ok(count)
}
#[tauri::command]
async fn mark_scope_read(state: State<'_, AppState>, query: ArticleQuery) -> Result<usize, String> {
    database(&state, move |db| db.mark_scope_read(&query)).await
}
#[tauri::command]
async fn undo(state: State<'_, AppState>) -> Result<usize, String> {
    database(&state, |db| db.undo()).await
}
#[tauri::command]
async fn set_progress(state: State<'_, AppState>, id: i64, progress: f64) -> Result<(), String> {
    database(&state, move |db| db.set_progress(id, progress)).await
}
#[tauri::command]
async fn extract_article(state: State<'_, AppState>, id: i64) -> Result<Article, String> {
    let generation = state.generation.load(Ordering::Acquire);
    let article = database(&state, move |db| db.article(id)).await?;
    let extracted = state.network.extract(&article.summary.url).await?;
    database_generation(&state, generation, move |db| {
        db.set_content(id, &extracted.content, true)?;
        db.article(id)
    })
    .await
}
#[tauri::command]
async fn cache_article(state: State<'_, AppState>, id: i64) -> Result<Article, String> {
    cache_one(&state, id).await
}
#[tauri::command]
async fn create_folder(state: State<'_, AppState>, name: String) -> Result<i64, String> {
    database(&state, move |db| db.create_folder(&name)).await
}
#[tauri::command]
async fn rename_folder(state: State<'_, AppState>, id: i64, name: String) -> Result<(), String> {
    database(&state, move |db| db.rename_folder(id, &name)).await
}
#[tauri::command]
async fn delete_folder(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    database(&state, move |db| db.delete_folder(id)).await
}
#[tauri::command]
async fn update_feed(
    state: State<'_, AppState>,
    id: i64,
    title: String,
    folder_id: Option<i64>,
) -> Result<(), String> {
    database(&state, move |db| db.update_feed(id, &title, folder_id)).await
}
#[tauri::command]
async fn delete_feed(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    database(&state, move |db| db.delete_feed(id)).await
}
#[tauri::command]
async fn get_settings(state: State<'_, AppState>) -> Result<HashMap<String, String>, String> {
    database(&state, |db| db.get_settings()).await
}
#[tauri::command]
async fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    if key.len() > 128 || value.len() > 65536 {
        return Err("This setting is too large.".into());
    }
    database(&state, move |db| db.set_setting(&key, &value)).await
}

#[derive(Serialize)]
struct ImportReport {
    imported: usize,
    errors: Vec<String>,
}
#[tauri::command]
async fn import_opml(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<ImportReport, String> {
    let generation = state.generation.load(Ordering::Acquire);
    let mut report = ImportReport {
        imported: 0,
        errors: vec![],
    };
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Import subscriptions")
        .add_filter("OPML subscriptions", &["opml", "xml"])
        .pick_file()
        .await
    else {
        return Ok(report);
    };
    let path = file.path().to_owned();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let info = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if info.len() > 10 * 1024 * 1024 {
            return Err("This OPML file is too large (maximum 10 MB).".to_string());
        }
        let xml =
            std::fs::read_to_string(&path).map_err(|e| format!("Could not read OPML: {e}"))?;
        db::parse_opml(&xml)
    })
    .await
    .map_err(|e| e.to_string())??;
    if entries.len() > 2000 {
        return Err("Please import at most 2,000 subscriptions at a time.".into());
    }
    let mut folders: HashMap<String, i64> = database(&state, |db| {
        Ok(db
            .library()?
            .folders
            .into_iter()
            .map(|f| (f.name, f.id))
            .collect())
    })
    .await?;
    let mut imports = Vec::new();
    for (url, folder) in entries {
        let folder_id = if let Some(name) = folder {
            if let Some(id) = folders.get(&name) {
                Some(*id)
            } else {
                let n = name.clone();
                let id =
                    database_generation(&state, generation, move |db| db.create_folder(&n)).await?;
                folders.insert(name, id);
                Some(id)
            }
        } else {
            None
        };
        imports.push((url, folder_id));
    }
    let total = imports.len();
    let network = state.network.clone();
    let mut requests = stream::iter(imports.into_iter().map(|(url, folder_id)| {
        let network = network.clone();
        async move {
            let result = network.fetch_feed(&url, None, None).await;
            (url, folder_id, result)
        }
    }))
    .buffer_unordered(4);
    let mut completed = 0;
    while let Some((url, folder_id, result)) = requests.next().await {
        if state.generation.load(Ordering::Acquire) != generation {
            return Err("Import stopped because the library was restored.".into());
        }
        match result {
            Ok(result) => {
                if let Some(preview) = result.preview {
                    match database_generation(&state, generation, move |db| {
                        db.subscribe(&preview, folder_id)
                    })
                    .await
                    {
                        Ok(_) => report.imported += 1,
                        Err(e) => report.errors.push(format!("{url}: {e}")),
                    }
                }
            }
            Err(e) => report.errors.push(format!("{url}: {e}")),
        }
        completed += 1;
        let _ = app.emit(
            "import-progress",
            serde_json::json!({"completed":completed,"total":total}),
        );
    }
    Ok(report)
}
#[tauri::command]
async fn export_opml(state: State<'_, AppState>) -> Result<bool, String> {
    let xml = database(&state, |db| db.export_opml()).await?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export subscriptions")
        .set_file_name("Still-subscriptions.opml")
        .add_filter("OPML subscriptions", &["opml"])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || std::fs::write(path, xml))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Could not export subscriptions: {e}"))?;
    Ok(true)
}
#[tauri::command]
async fn create_backup(state: State<'_, AppState>) -> Result<bool, String> {
    let name = format!(
        "Still-{}.stillbackup",
        chrono::Local::now().format("%Y-%m-%d")
    );
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Back up your library")
        .set_file_name(name)
        .add_filter("Still backup", &["stillbackup"])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    database(&state, move |db| db.backup(&path)).await?;
    Ok(true)
}
#[tauri::command]
async fn restore_backup(state: State<'_, AppState>) -> Result<bool, String> {
    if state.refreshing.load(Ordering::Acquire) {
        return Err("Please wait for the refresh to finish before restoring a backup.".into());
    }
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Restore a Still library")
        .add_filter("Still backup", &["stillbackup", "sqlite", "db"])
        .pick_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    let recovery = state.library_path.with_file_name(format!(
        "Before-restore-{}.stillbackup",
        chrono::Utc::now().format("%Y%m%dT%H%M%S%.9fZ")
    ));
    let generation = state.generation.clone();
    database(&state, move |db| {
        db.backup(&recovery)?;
        db.restore(&path)?;
        generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
    })
    .await?;
    Ok(true)
}
#[tauri::command]
async fn cleanup_cache(state: State<'_, AppState>, days: i64) -> Result<usize, String> {
    if days < 1 {
        return Err("Keep at least one day of read articles.".into());
    }
    database(&state, move |db| db.cleanup(days)).await
}
#[tauri::command]
async fn open_external(url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|_| "That link is not a valid URL.".to_string())?;
    if !["http", "https"].contains(&parsed.scheme())
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Only web links can be opened.".into());
    }
    tauri::async_runtime::spawn_blocking(move || open::that(parsed.as_str()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Could not open your browser: {e}"))
}

fn data_path(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    // A separate library is useful for automated smoke tests and development.
    let dir = std::env::var_os("STILL_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or(app.path().app_data_dir()?);
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join("library.sqlite"))
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let library_path = data_path(app)?;
            let store = Store::open(&library_path).map_err(std::io::Error::other)?;
            let network = Network::new().map_err(std::io::Error::other)?;
            app.manage(AppState {
                store: Arc::new(Mutex::new(store)),
                network,
                refreshing: Arc::new(AtomicBool::new(false)),
                generation: Arc::new(AtomicU64::new(0)),
                translation_epoch: Arc::new(AtomicU64::new(0)),
                translator: Arc::new(translation::Translator::new(
                    library_path.with_file_name("Translation Models"),
                )),
                library_path,
            });
            use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
            let about = PredefinedMenuItem::about(
                app,
                Some("About Still"),
                Some(tauri::menu::AboutMetadata {
                    name: Some("Still".into()),
                    version: Some(env!("CARGO_PKG_VERSION").into()),
                    comments: Some("A quiet home for the things you read.".into()),
                    ..Default::default()
                }),
            )?;
            let settings =
                MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
            let app_menu = Submenu::with_items(
                app,
                "Still",
                true,
                &[
                    &about,
                    &PredefinedMenuItem::separator(app)?,
                    &settings,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::show_all(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?;
            let add = MenuItem::with_id(
                app,
                "subscribe",
                "Add Subscription…",
                true,
                Some("CmdOrCtrl+n"),
            )?;
            let import = MenuItem::with_id(
                app,
                "import",
                "Import Subscriptions…",
                true,
                Some("CmdOrCtrl+o"),
            )?;
            let file = Submenu::with_items(
                app,
                "File",
                true,
                &[
                    &add,
                    &import,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, None)?,
                ],
            )?;
            let undo = MenuItem::with_id(
                app,
                "undo",
                "Undo Article Change",
                true,
                Some("CmdOrCtrl+z"),
            )?;
            let edit = Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &undo,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?;
            let refresh =
                MenuItem::with_id(app, "refresh", "Refresh Feeds", true, Some("CmdOrCtrl+r"))?;
            let search =
                MenuItem::with_id(app, "search", "Search Library", true, Some("CmdOrCtrl+f"))?;
            let view = Submenu::with_items(
                app,
                "View",
                true,
                &[
                    &refresh,
                    &search,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::fullscreen(app, None)?,
                ],
            )?;
            let window = Submenu::with_items(
                app,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                ],
            )?;
            let shortcuts =
                MenuItem::with_id(app, "shortcuts", "Keyboard Shortcuts", true, None::<&str>)?;
            let help = Submenu::with_items(app, "Help", true, &[&shortcuts])?;
            app.set_menu(Menu::with_items(
                app,
                &[&app_menu, &file, &edit, &view, &window, &help],
            )?)?;
            app.on_menu_event(|app, event| {
                let _ = app.emit("menu-action", event.id().as_ref());
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_library,
            get_articles,
            get_article,
            discover_feeds,
            subscribe,
            refresh_feeds,
            set_article_state,
            mark_scope_read,
            undo,
            set_progress,
            extract_article,
            cache_article,
            create_folder,
            rename_folder,
            delete_folder,
            update_feed,
            delete_feed,
            get_settings,
            set_setting,
            import_opml,
            export_opml,
            create_backup,
            restore_backup,
            cleanup_cache,
            translation::local_translation,
            open_external
        ])
        .build(tauri::generate_context!())
        .expect("Still could not start");
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });
}
