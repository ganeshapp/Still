# Still release validation

Tested on the development Mac (Apple silicon). The shipped bundle targets macOS 12 and later; other macOS versions and Intel hardware have not been tested in this session.

## Automated checks

- Strict TypeScript checks pass, including build and packaging scripts.
- Rust formatting check passes.
- All 29 default Rust tests pass. The additional opt-in integration test also passes with both real models. Coverage includes SQLite state and deduplication, pagination, scoped undo, FTS, folder behavior, saved retention, cleanup, OPML, backup and restore, RSS/Atom/JSON parsing, HTML sanitization, extraction, discovery, conditional HTTP, redirects, size limits, offline images and the translation cache. The cache tests exercise language isolation, exact text matching, cleanup, saved items, bounds, backup and pre-translation restore.
- Loopback HTTP fixtures run with network access; the restricted execution sandbox otherwise prevents opening their fixture ports.

## Link handling and appearance in 1.2.1

- On macOS WebKit the reader in 1.2.0 suppressed event handlers attached to the sandboxed document, including the link handler. The three destinations from Susam Pal’s post remained valid in the feed. The new native regression suite failed on that release and passed on the fix.
- The [link checks](../tests/reader_links.js) cover 28 assertions including nested links, Return, Command-click, middle-click, retained scroll position, cached article restoration, footnotes, invalid addresses and blocking publisher scripts. The host uses a callback to observe navigation requests without opening the developer’s browser.
- The complete interface suite exercises all five palettes in standard light and compact dark windows. It checks the visible color of links and surfaces, settings persistence through the test bridge, the type preview, reading position, and the `open_external` command for article, translated and toolbar links. All 206 interface assertions passed with simulated native replies.
- The separate reader tests passed 25 translation assertions and 29 math assertions. These include checks for active content restrictions after the frame change.

```sh
deno task build
tests/run_math_webkit.sh --links --exit
tests/run_math_webkit.sh --translation --exit
tests/translation_ui.sh
```

## Offline translation in 1.2.0

- Still independently downloaded both models from the [public release](https://github.com/ganeshapp/still-models/releases/tag/models-v1), checked the archives and individual file hashes, and translated Chinese and Korean text locally. The opt-in integration test also removes a loaded model, confirms the second pack remains available, changes one byte in a disposable tokenizer and confirms that Still rejects the damaged file.
- Opening an article with a missing pack does not download it. Detection, status and cache lookup work offline. Rust tests cover the two supported directions, request limits, language detection, cancellation and job isolation. Only an explicit installation request can start a download.
- A WebKit reader passed 24 checks covering translated and bilingual layout, position, sandboxing, links, math, code and text handling.
- The [WebKit interface tests](../tests/translation_ui.sh) passed 65 checks each at 1380 × 880 in light mode and 960 × 620 in dark mode, plus four with translation unavailable. Simulated native replies exercise download consent, progress, cancellation, failure recovery, removal, article switching, modes, per-feed preferences and cache hits.
- The signed release app ran with an isolated home and a temporary copy of the three-post Ruanyifeng library. With an empty translation cache and the two verified packs, it translated issue 424 from Chinese into English. The first plain paragraph reached SQLite in 1.78 seconds. All 137 unique source fragments, including the title, 52 plain paragraphs, inline links and footer, were cached in 16.77 seconds. The Korean fixture's title and two paragraphs were cached in 1.52 seconds. The test checked source preservation, SQLite integrity and foreign keys. Times include launch and vary with hardware and article length.
- Coverage checks count cached passages. They do not measure linguistic accuracy. For example, the Chinese model rendered a software repository as “warehouse” in the article title. The bilingual view keeps the original readable.

To reproduce on an Apple silicon Mac, run these commands in the project directory. The optional model test downloads about 193 MB on first use. The fixture command requires an empty or missing directory and the current article can change as the feed updates. Skip that command to reuse the existing fixture.

```sh
deno task test
deno task build
tests/run_math_webkit.sh --translation --exit
tests/translation_ui.sh
STILL_KEEP_TEST_PACKS=1 cargo test --manifest-path src-tauri/Cargo.toml github_packs_and_real_offline_inference -- --ignored --nocapture
cargo run --manifest-path src-tauri/Cargo.toml --example seed_smoke -- "$PWD/artifacts/translation-feed" https://www.ruanyifeng.com/blog/atom.xml
deno task dmg
python3 tests/translation_release.py
```

## Math rendering regression

- All 18 Deno tests pass. They cover the reported article's inline and display equations, multiline TeX, aligned integrals, bare `align*`, delimiter preservation, currency and escaping, malformed input, untrusted commands, macro isolation, and parsing limits.
- All 116 equations extracted from `https://susam.net/msc-maths.html` (97 inline and 19 display) compile to MathML with the bundled renderer, `trust: false`, and bounded expansion. The committed fixture contains eight formula-only examples; the complete article is not part of the app or fixtures.
- A shared parser budget prevents repeated scans of malformed input while preserving the original text. On this Mac, 32 KB of unmatched openers fell from approximately 450 ms to 4 ms; 64 KB fell from approximately 826 ms to 3 ms. Regression tests check the bounds and source preservation without relying on timing.
- Isolated native WebKit validation passes all 29 DOM, layout, security, and theme checks using the actual built `Reader` class. The complete article renders 116 equations with zero fallback spans. Code samples and dollar prices remain unchanged; unsupported commands retain their original notation; publisher scripts, unsafe URLs, and active HTML are absent; the sandbox and content security policy block publisher scripts. The page has no horizontal overflow at either 1040 px or 360 px, while oversized display equations scroll within their own block.
- Visually inspected the prime-number-theorem fractions and limits in the dark theme and the aligned functional integrals in the light theme. Both use native MathML and inherit the reader foreground color. The [WebKit test runner](../tests/run_math_webkit.sh) produces the results and screenshots locally with the commands below.

To reproduce the native math check on macOS, first provide the downloaded article at `artifacts/math-original.html`, then run:

```sh
deno task build
tests/run_math_webkit.sh --exit --theme dark --section prime --snapshot /tmp/still-math-prime-dark.png
tests/run_math_webkit.sh --exit --theme light --section functionals --snapshot /tmp/still-math-functionals-light.png
```

Omit `--exit` for an interactive test window with article, safety-fixture, section, and theme controls. The launcher compiles a small Objective-C program against Cocoa and WebKit without installing dependencies. It uses a nonpersistent WebKit data store and enables local file imports only for the test window; access is scoped to the project directory and the production reader sandbox remains unchanged. The process needs normal macOS window-server access. Successful runs print a `STILL_MATH_REPORT` JSON line and exit with status 0; failed assertions exit with status 1.

## Live data checks

- Daring Fireball RSS: feed download and parsing succeeded.
- Simon Willison Atom: feed download and conditional HTTP 304 refresh succeeded.
- Local extraction of “Here’s how I use LLMs to help me write code” succeeded, returning sanitized article HTML with four embedded images.
- An isolated library of the two real feeds was backed up and restored into a separate database; feed/article/saved counts, reading position, and cached content matched.
- The app honors macOS system certificate trust and keeps TLS verification enabled.

## Native app checks

The actual Tauri app was launched with a separate fixture library, then inspected through its accessibility tree and screenshots. Verified:

- Three-pane light and dark layouts and readable article typography.
- Opening an article updates unread counts while preserving list position.
- Saving an article updates its controls and the Saved count.
- Command-F focuses search and SQLite-backed search returns matching articles.
- Command-comma opens settings; changing appearance updates the reader.
- Command-N opens subscription discovery; a website URL produces the correct feed preview.
- A background refresh surfaces new articles through a banner while retaining the current list.
- The native backup save dialog wrote an 81-article, two-saved-article backup; SQLite integrity check returned `ok`.
- First-run onboarding displays an empty library with add-feed and OPML actions.

Inspection found and prompted fixes for read-indicator accessibility and native search clearing. The final release includes those fixes.

## Distribution of 1.2.0

The public disk image `Still-1.2.0-Apple-Silicon.dmg` is 7.82 MiB and passes `hdiutil verify`. The app is approximately 18 MiB. The native engine uses system libraries and has no runtime dependency on translation frameworks, Homebrew or Python. The two packs are separate downloads. The bundle contains the MIT license, the KaTeX license, and engine and model notices. The DMG includes the Rust dependency notices.

The public DMG was mounted read-only. The app inside passed `codesign --verify --deep --strict` and matched the packaged executable byte for byte. Running the isolated translation test directly from the mounted image covered 137 Chinese fragments in 17.30 seconds and three Korean fragments in 1.53 seconds. Both SQLite integrity checks passed.

The release is a local ad-hoc-signed Apple silicon build. Developer ID signing, Apple notarization, and Intel hardware testing remain external release steps for wider distribution. No Apple Developer identity was available on this Mac. No subscriptions or fixture content are embedded in the application.
