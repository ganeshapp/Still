# Still

A quiet RSS reader for macOS. Follow blogs, read offline, and translate Chinese and Korean articles into English on your Mac. Your subscriptions, saved articles and reading history stay in a local SQLite database. Still needs no account and collects no telemetry.

**[Download Still for Apple silicon](https://github.com/ganeshapp/Still/releases/latest)** · [Translation packs](https://github.com/ganeshapp/still-models/releases/tag/models-v1) · [MIT license](https://github.com/ganeshapp/Still/blob/main/LICENSE)

## Install

The DMG targets Apple silicon Macs running macOS 12 or later. Open the disk image, drag **Still** into **Applications**, then launch it and choose **Add a feed** or import an OPML file. If you're updating, quit Still before replacing the existing app.

The app has an ad hoc signature. It has no Apple Developer ID signature or notarization, so macOS may block it on first launch. Review [Apple’s guidance on opening downloaded apps](https://support.apple.com/en-us/102445) and the SHA-256 checksum on the release page before opening it.

## Build from source

Still uses Rust, Tauri 2, plain TypeScript, HTML and CSS. On macOS, install Apple Command Line Tools, Python 3 with pip, Git, Rust 1.91 or later, Deno 2, Node 22.13 or later, and the Tauri CLI (`cargo install tauri-cli --version '^2' --locked`).

```sh
git clone https://github.com/ganeshapp/Still.git
cd Still
deno task dev       # Build frontend and launch native development app
deno task app       # Build and verify release/Still.app
deno task dmg       # Also produce a drag-to-Applications disk image
deno task test      # Type checking, math regressions, and Rust tests
```

Deno type-checks TypeScript and runs the build. Node's built-in TypeScript eraser emits native browser modules. Neither tool downloads npm packages. The installed app contains the interface assets, Rust application, and a native CPU translation engine. The first native build downloads pinned CMake and Ninja tools into `artifacts/ct2-build` and builds CTranslate2 and SentencePiece from pinned sources using `scripts/build-ct2.sh`. Python, Deno and Node are build tools only. `Cargo.lock` pins Rust dependencies.

## Read your way

- Subscribe by pasting a website or direct RSS, Atom, or JSON Feed address. Preview the discovered feed before adding it.
- Keep a chronological library, browse individual feeds or folders, filter unread articles, and collect saved articles.
- Search locally across titles, authors, summaries, feed content, and extracted full articles.
- Use the **T** button in the reader toolbar or **Settings → Appearance** to choose Sage, Graphite, Ocean, Sepia or Plum. Each palette works with Light, Dark and System. Changing colors keeps your reading position. You can also adjust the typeface, text size and line width.
- Web links open in your default browser, including links to other pages on the same site and “Read on website.” Footnotes and section links scroll to their destinations in the current article. If a destination is missing from the feed, Still opens the original page at that fragment. Command-click a section link to go directly to the browser.
- Load the full article using local Readability extraction. Open the original website whenever a publisher blocks extraction or requires a login.
- Read cached text offline. Opening or saving an article attempts to cache its images; cached raster images are embedded in the database and included in backups. Unavailable images can be retried by reopening the article. Scripts, video players, and remote embeds are not loaded inside the reader.
- Read mathematical articles with locally typeset inline and display equations, including aligned formulas. Bundled KaTeX converts explicit TeX notation into native MathML without network requests or publisher scripts. Already-cached articles benefit immediately; code examples and ordinary dollar amounts remain unchanged.
- Refresh without losing your current article. New items are offered through a refresh banner. Reading positions, selected source, and window geometry are remembered.
- Mark the current feed/folder/filter read and undo article state changes. Saved articles survive cleanup and unsubscribing.
- Import/export OPML subscriptions with folders. Full library backups include content, states, reading progress, folders, settings, and search data.

## Translate an article

Open a Chinese or Korean post and click **Download & translate**. The button shows the download size. Choose **Always translate this feed** for future posts. You can also install, cancel or remove individual packs in **Still → Settings → Translation**.

| Language | Download | Installed size |
| --- | ---: | ---: |
| Chinese → English (trained for Simplified Chinese) | 74.5 MB | 84.9 MB |
| Korean → English | 118.9 MB | 133.7 MB |

Still downloads models only when requested. It checks the archive and extracted files against SHA-256 values bundled with the app. Packs live in `Translation Models` beside the library and stay out of backups. GitHub hosts the [versioned model release](https://github.com/ganeshapp/still-models/releases/tag/models-v1). The app includes model credits and engine licenses in Contents/Resources.

- Press **T** to translate or restore the original. The language button lets you correct the detected language and choose translated or bilingual reading. The bilingual view places each English translation below the original passage.
- The default is **Offer to translate**. Individual feed settings take priority. Automatic mode translates nearby list titles and previews and the article you open. It never downloads a model without a click. Search matches the original text.
- The built-in CTranslate2 engine loads one language at a time on demand and releases it after three idle minutes. No helper app, account, language service or API key is needed. Once downloaded, translation works offline.
- Translations appear in batches. The first reading of a long article can take time. The small models can mistranslate names, short links, specialist terms and sentences split by inline formatting. Keep the bilingual view handy. Links, code, images and equations stay in place. Text in images is not translated.
- Still caches translated passages in SQLite and includes them in backups. **Clear cache** retains the original articles and both packs. Removing a pack retains cached translations. Opening an uncached passage will offer the download again.

## Privacy and storage

By default, the database is at `~/Library/Application Support/com.still.reader/library.sqlite`. Back up through Settings to obtain a consistent standalone `.stillbackup` file; do not copy an active SQLite file without its journal. Before a restore, the current library is backed up to a dated `Before-restore-….stillbackup` file beside the database.

Still accesses the publications you subscribe to or open, their advertised feeds, and their image hosts. For translation, Still contacts GitHub and its release download host only when you request a pack. Model requests contain no article text, URLs or feed details. Publisher content is sanitized in Rust and again at the reader boundary, then displayed inside a sandboxed reader. Still inserts sanitized nodes only after the frame’s content security policy is active. The policy blocks publisher scripts, network requests and remote images. The sandbox blocks forms, popups and top-level navigation.

Refresh uses conditional HTTP requests, bounded download sizes, timeouts, and a four-feed concurrency limit. Refresh failures are associated with the affected feed; previously downloaded articles stay available. Feeds refresh while the app is open. Still does not install a background daemon.

Automatic cleanup is intentionally avoided. Settings offers explicit cleanup of old read, unsaved articles. A compact history prevents those articles from reappearing as unread on the next feed refresh. Saved and unread articles remain in the library.

## Project layout

| Path | Purpose |
| --- | --- |
| `src/` | Vanilla TypeScript interface and CSS |
| `src/palettes.ts` | Shared colors for the window, appearance previews and article |
| `src-tauri/src/lib.rs` | Native commands, menus, dialogs, and task coordination |
| `src-tauri/src/db.rs` | SQLite schema, search, undo, OPML, backup/restore |
| `src-tauri/src/feed.rs` | Feed transport/discovery, parsing, extraction, image caching |
| `src-tauri/src/models.rs` | Shared serialized data structures |
| `src-tauri/src/translation.rs`, `src-tauri/src/translation/` and `src-tauri/native/Translation.cpp` | Local language detection, model downloads, inference and cancellation |
| `scripts/build.ts` | Dependency-free frontend build |
| `scripts/build-ct2.sh` | Builds the embedded translation engine and collects third-party notices |
| `scripts/package.ts` | Build, signature verification, app and disk-image packaging |
| `scripts/notices.ts` | Collect license notices for locked Rust dependencies |

The frontend build deliberately uses installed tools only. It does not need npm registry access. Rust dependencies are downloaded by Cargo during the first build.

The only third-party frontend runtime library is a pinned, vendored KaTeX ES module, used to produce native MathML. Its MIT license and source/checksums are included in `src/vendor/katex/` and the built assets. No math fonts, CDN requests, or package installs are required. Explicit delimiters (`\(...\)`, `\[...\]`, `$$...$$`) and equation/align/gather/multline environments are supported; unsupported notation remains visible as source text.

For a separate development or smoke-test library, launch the binary with `STILL_DATA_DIR=/absolute/test/directory`. This avoids mixing test subscriptions into your personal library.

## Scope

Cloud sync, accounts, AI summaries, read-aloud, and annotations are outside this release. Full-text extraction cannot bypass publisher paywalls or recreate JavaScript-only pages. Image downloads have per-image and per-article limits to keep the app responsive.

## License

Still’s own code is available under the [MIT License](LICENSE). Third-party dependencies and optional models retain their respective licenses. See the [KaTeX license](src/vendor/katex/LICENSE), [model notices](docs/MODEL-NOTICES.md) and the notices included in the distribution.
