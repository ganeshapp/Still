//! Populate an explicitly supplied, empty fixture directory with real feeds.
//! Run with: cargo run --example seed_smoke -- /tmp/still-smoke-UNIQUE URL URL
//! This never discovers or opens the normal application data directory.
use std::{error::Error, fs, path::PathBuf};
use still_lib::{db::Store, feed::Network, models::ArticleQuery};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args().skip(1);
    let directory = PathBuf::from(
        args.next()
            .ok_or("Usage: seed_smoke EMPTY_FIXTURE_DIRECTORY FEED_URL [FEED_URL …]")?,
    );
    let urls: Vec<String> = args.collect();
    if urls.is_empty() {
        return Err("Supply at least one real feed URL.".into());
    }
    if !directory.is_absolute() {
        return Err("The fixture directory must be an absolute path.".into());
    }
    if directory.exists() && fs::read_dir(&directory)?.next().is_some() {
        return Err(
            "Refusing to modify a nonempty directory. Choose a new smoke-test directory.".into(),
        );
    }
    fs::create_dir_all(&directory)?;
    fs::write(
        directory.join(".still-smoke-fixture"),
        "Isolated Still UI test data.\n",
    )?;
    let mut store = Store::open(&directory.join("library.sqlite"))?;
    let network = Network::new()?;
    let design = store.create_folder("Design")?;
    let technology = store.create_folder("Technology")?;
    for (index, url) in urls.iter().enumerate() {
        let fetched = network.fetch_feed(url, None, None).await?;
        let preview = fetched.preview.ok_or("Feed returned no content.")?;
        let count = preview.articles.len();
        let title = preview.title.clone();
        let folder = if index % 2 == 0 { design } else { technology };
        store.subscribe(&preview, Some(folder))?;
        println!("Imported {title}: {count} entries");
    }
    let articles = store.list_articles(&ArticleQuery::default())?;
    let first = articles.first().ok_or("The feeds contained no articles.")?;
    let id = first.id;
    store.set_article_state(&[id], Some(true), Some(true))?;
    store.set_progress(id, 0.37)?;
    let article = store.article(id)?;
    match network
        .cache_images(&article.content, &article.summary.url)
        .await
    {
        Ok(html) => store.set_content(id, &html, false)?,
        Err(error) => eprintln!("Image cache incomplete; article text remains offline: {error}"),
    }
    store.set_setting("ui.theme", "light")?;
    let library = store.library()?;
    let backup_path = directory.join("Smoke.stillbackup");
    store.backup(&backup_path)?;

    let check_path = directory.join("restore-check.sqlite");
    {
        let mut restored = Store::open(&check_path)?;
        restored.restore(&backup_path)?;
        let check = restored.library()?;
        if check.article_count != library.article_count
            || check.saved_count != library.saved_count
            || check.feeds.len() != library.feeds.len()
            || restored.article(id)?.summary.reading_progress != 0.37
            || restored.article(id)?.content != store.article(id)?.content
        {
            return Err("Backup round-trip verification failed.".into());
        }
    }
    fs::remove_file(&check_path)?;
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(format!("{}{suffix}", check_path.display()));
    }
    println!(
        "Ready: {} feeds, {} articles, {} unread, {} saved. Backup round-trip verified.\nFixture: {}",
        library.feeds.len(), library.article_count, library.unread_count, library.saved_count, directory.display()
    );
    Ok(())
}
