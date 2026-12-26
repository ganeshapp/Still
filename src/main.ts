import { debounce, errorText, escapeHTML as esc, invoke } from "./bridge.ts";
import { icon, mark } from "./icons.ts";
import { Reader } from "./reader.ts";
import { paintPalette, paletteId, palettes } from "./palettes.ts";
import { TranslationUI } from "./translationUI.ts";
import type { FeedRule } from "./translation.ts";
import type {
  Article,
  ArticleQuery,
  ArticleSummary,
  Feed,
  FeedPreview,
  Library,
  RefreshReport,
  Scope,
  Settings,
} from "./types.ts";

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing interface element: ${selector}`);
  return element;
};
const emptyLibrary: Library = {
  feeds: [],
  folders: [],
  unread_count: 0,
  saved_count: 0,
  article_count: 0,
};
let library: Library = emptyLibrary;
let settings: Settings = {};
let scope: Scope = { kind: "all" };
let unreadOnly = false;
let search = "";
let articles: ArticleSummary[] = [];
let selected: Article | null = null;
let reader: Reader;
let translation: TranslationUI;
let showingFull = true;
let listGeneration = 0;
let selectionGeneration = 0;
let loadingList = false;
let hasMore = false;
let refreshing = false;
let refreshedPreviews = false;
let newArticleCount = 0;
let refreshTimer = 0;
let toastTimer = 0;
let lastFocus: HTMLElement | null = null;
let dialogGeneration = 0;
let lastRefresh: Date | null = null;
let virtualStart = 0;
let virtualEnd = 0;
let virtualFrame = 0;
let restoringSession = false;
let progressWrites: Promise<void> = Promise.resolve();
let importing = false;
const collapsedFolders = new Set<number>();
const PAGE_SIZE = 70;
const ROW_HEIGHT = 165;
const persistSession = debounce(() => {
  if (restoringSession) return;
  const session = JSON.stringify({
    scope,
    unreadOnly,
    search,
    selectedId: selected?.id ?? null,
    listTop: $("#article-list").scrollTop,
    loadedCount: articles.length,
  });
  settings["ui.session"] = session;
  void invoke("set_setting", { key: "ui.session", value: session }).catch(() => {});
}, 350);

function button(
  action: string,
  label: string,
  glyph: string,
  cls = "icon-button",
  extra = "",
): string {
  return `<button class="${cls}" data-action="${action}" title="${esc(label)}" aria-label="${
    esc(label)
  }" ${extra}>${icon(glyph)}</button>`;
}
function applyTheme(): void {
  const preference = settings["ui.theme"] || "system";
  const dark = preference === "dark" ||
    (preference === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  const mode = dark ? "dark" : "light";
  paintPalette(document.documentElement, paletteId(settings["ui.palette"]), mode);
  paintSwatches();
}

function paintSwatches(): void {
  const mode = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  for (const swatch of document.querySelectorAll<HTMLElement>("[data-swatch]")) {
    paintPalette(swatch, paletteId(swatch.dataset.swatch), mode);
  }
}
function shell(): void {
  $("#app").innerHTML = `<aside class="sidebar" aria-label="Your subscriptions">
    <div class="sidebar-brand" data-tauri-drag-region><div class="wordmark" data-tauri-drag-region>${mark}<span data-tauri-drag-region>Still</span></div>${
    button("subscribe", "Add a feed (⌘N)", "plus", "icon-button add-button")
  }</div>
    <div class="sidebar-content"><nav id="library-nav" aria-label="Library"></nav><div class="section-label"><span>YOUR FEEDS</span><div>${
    button("new-folder", "New folder", "folder", "icon-button tiny")
  }${
    button("subscribe", "Add a feed", "plus", "icon-button tiny")
  }</div></div><nav id="feeds-nav" aria-label="Feeds and folders"></nav></div>
    <div class="sidebar-bottom"><button class="sync-status" data-action="refresh" title="Refresh all feeds (⌘R)">${
    icon("refresh")
  }<span id="sync-label">All on your Mac</span></button>${
    button("settings", "Settings (⌘,)", "settings")
  }</div>
  </aside>
  <section class="list-pane" aria-label="Articles"><header class="list-header"><div class="heading-row"><div><div class="eyebrow" id="list-eyebrow">YOUR READING ROOM</div><h1 id="scope-title">All articles</h1></div>${
    button("scope-menu", "Article actions", "more")
  }</div><label class="search-box">${
    icon("search")
  }<input id="search-input" type="search" placeholder="Search your library" aria-label="Search articles" autocomplete="off" spellcheck="false"><kbd>⌘F</kbd></label><div class="list-controls"><span id="article-count"></span><button id="unread-toggle" class="filter-button" data-action="toggle-unread" aria-pressed="false">Unread only</button></div></header>
  <button id="new-articles" class="new-articles hidden" data-action="show-new">${
    icon("up")
  }<span></span></button><div id="article-list" class="article-list" tabindex="0" aria-label="Article list"></div><div class="list-footer"><span>Newest first</span><span id="list-footer-detail">A little less noise.</span></div></section>
  <main class="reader-pane" aria-label="Reading pane"><header class="reader-toolbar"><div id="reader-left-tools"><span class="reader-idle-label">A little space to read.</span></div><div id="reader-right-tools">${
    button("appearance", "Reading appearance", "text")
  }</div></header><div id="translation-strip" class="translation-strip hidden" role="region" aria-label="Translation"></div><div id="reader-empty" class="reader-empty"></div><div id="reader-content" class="reader-content hidden"></div><footer id="reader-footer" class="reader-footer hidden"><span id="reading-status">Available offline</span><div class="reader-pagination">${
    button("previous", "Previous article (K)", "up", "icon-button tiny")
  }${button("next", "Next article (J)", "down", "icon-button tiny")}</div></footer></main>`;
  reader = new Reader($("#reader-content"), {
    onProgress: (id, progress) => {
      if (selected?.id === id) {
        selected.reading_progress = progress;
        updateReadingStatus();
      }
      progressWrites = progressWrites.then(() => invoke<void>("set_progress", { id, progress }))
        .catch(() => {});
    },
    onLink: openExternal,
    onKey: handleKeyboard,
  });
  translation = new TranslationUI($("#translation-strip"), {
    settings: () => settings,
    article: () => selected,
    full: () => showingFull,
    render: (view) => {
      if (selected) reader.render(selected, settings, showingFull, true, view);
    },
    renderList: () => renderArticles(true),
    modal,
    close: closeModal,
    notify: toast,
  });
  $("#app").addEventListener("click", handleAppClick);
  $("#search-input").addEventListener(
    "input",
    debounce(() => {
      search = $<HTMLInputElement>("#search-input").value.trim();
      void loadArticles();
    }, 220),
  );
  $("#search-input").addEventListener("search", () => {
    const value = $<HTMLInputElement>("#search-input").value.trim();
    if (search !== value) {
      search = value;
      void loadArticles();
      persistSession();
    }
  });
  $("#article-list").addEventListener("scroll", () => {
    persistSession();
    schedulePreviews();
    const list = $("#article-list");
    if (articles.length > 120 && !virtualFrame) {
      virtualFrame = requestAnimationFrame(() => {
        virtualFrame = 0;
        const nextStart = Math.max(0, Math.floor(list.scrollTop / ROW_HEIGHT) - 5);
        if (nextStart !== virtualStart) renderArticles(true);
      });
    }
    if (list.scrollHeight - list.clientHeight - list.scrollTop < 450 && hasMore && !loadingList) {
      void loadMore();
    }
  }, { passive: true });
  $("#article-list").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      navigateArticle(event.key === "ArrowDown" ? 1 : -1);
    }
  });
  document.addEventListener("keydown", handleKeyboard);
  $("#modal").addEventListener("close", () => {
    dialogGeneration++;
    lastFocus?.focus();
  });
  $("#modal").addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('[data-action="close-modal"]')) closeModal();
    if (target === $("#modal")) {
      const rect = target.getBoundingClientRect();
      if (
        event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) closeModal();
    }
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    applyTheme();
    reader.rerender(settings);
  });
  window.addEventListener("pagehide", () => reader.flush());
  if (window.__TAURI__?.event) {
    void window.__TAURI__.event.listen<string>("menu-action", (event) => {
      const focused = document.activeElement as HTMLElement | null;
      switch (event.payload) {
        case "settings":
          showSettings();
          break;
        case "subscribe":
          showSubscribe();
          break;
        case "import":
          void safely(importOPML);
          break;
        case "refresh":
          void refresh();
          break;
        case "search":
          if (!$<HTMLDialogElement>("#modal").open) {
            $<HTMLInputElement>("#search-input").focus();
            $<HTMLInputElement>("#search-input").select();
          }
          break;
        case "shortcuts":
          showShortcuts();
          break;
        case "undo":
          if (focused?.matches("input,textarea,[contenteditable]")) document.execCommand("undo");
          else if (!$<HTMLDialogElement>("#modal").open) void undo();
          break;
      }
    }).catch(() => {});
    void window.__TAURI__.event.listen<{ completed: number; total: number }>(
      "refresh-progress",
      (event) => {
        if (refreshing) {
          $("#sync-label").textContent =
            `Checking ${event.payload.completed} of ${event.payload.total} feeds…`;
        }
      },
    ).catch(() => {});
    void window.__TAURI__.event.listen<{ completed: number; total: number }>(
      "import-progress",
      (event) => {
        if (importing) {
          toast(`Importing feeds… ${event.payload.completed} of ${event.payload.total}`);
          $("#sync-label").textContent =
            `Importing ${event.payload.completed} of ${event.payload.total}…`;
        }
      },
    ).catch(() => {});
  }
}

function scopeTitle(): string {
  if (scope.kind === "feed") return library.feeds.find((f) => f.id === scope.id)?.title || "Feed";
  if (scope.kind === "folder") {
    return library.folders.find((f) => f.id === scope.id)?.name || "Folder";
  }
  return { all: "All articles", unread: "Unread", saved: "Saved for later" }[scope.kind];
}
function activeScope(kind: Scope["kind"], id?: number): boolean {
  return scope.kind === kind && scope.id === id;
}
function scopeCount(): number {
  if (scope.kind === "unread") return library.unread_count;
  if (scope.kind === "saved") return library.saved_count;
  if (scope.kind === "feed") return library.feeds.find((f) => f.id === scope.id)?.unread_count || 0;
  if (scope.kind === "folder") {
    return library.feeds.filter((f) => f.folder_id === scope.id).reduce(
      (a, f) => a + f.unread_count,
      0,
    );
  }
  return library.article_count;
}
function renderSidebar(): void {
  $("#library-nav").innerHTML = ([["all", "All articles", "all", library.article_count], [
    "unread",
    "Unread",
    "unread",
    library.unread_count,
  ], ["saved", "Saved for later", "saved", library.saved_count]] as const).map((
    [kind, title, glyph, count],
  ) =>
    `<button class="nav-item ${activeScope(kind) ? "active" : ""}" data-scope="${kind}" ${
      activeScope(kind) ? 'aria-current="page"' : ""
    }>${icon(glyph)}<span>${title}</span><span class="nav-count">${count || ""}</span></button>`
  ).join("");
  const feedHTML = (feed: Feed): string =>
    `<div class="feed-row ${
      activeScope("feed", feed.id) ? "active" : ""
    }"><button class="feed-item" data-scope="feed" data-id="${feed.id}" title="${
      esc(feed.error || feed.title)
    }" ${activeScope("feed", feed.id) ? 'aria-current="page"' : ""}><span class="feed-avatar hue-${
      feed.id % 5
    }">${esc(initial(feed.title))}</span><span class="feed-name">${esc(feed.title)}</span>${
      feed.error
        ? `<span class="feed-error" aria-label="Refresh error">${icon("warning")}</span>`
        : `<span class="nav-count">${feed.unread_count || ""}</span>`
    }</button><button class="feed-options icon-button tiny" data-action="edit-feed" data-id="${feed.id}" aria-label="Manage ${
      esc(feed.title)
    }" title="Manage feed">${icon("more")}</button></div>`;
  const unfoldered = library.feeds.filter((f) => f.folder_id === null).map(feedHTML).join("");
  const folders = library.folders.map((folder) => {
    const feeds = library.feeds.filter((f) => f.folder_id === folder.id);
    const closed = collapsedFolders.has(folder.id);
    return `<div class="folder-group"><div class="folder-row ${
      activeScope("folder", folder.id) ? "active" : ""
    }"><button class="folder-collapse icon-button tiny ${
      closed ? "collapsed" : ""
    }" data-action="collapse-folder" data-id="${folder.id}" aria-expanded="${!closed}" aria-label="${
      closed ? "Expand" : "Collapse"
    } ${esc(folder.name)}">${
      icon("down")
    }</button><button class="folder-name" data-scope="folder" data-id="${folder.id}">${
      icon("folder")
    }<span>${esc(folder.name)}</span><span class="nav-count">${
      feeds.reduce((a, f) => a + f.unread_count, 0) || ""
    }</span></button><button class="feed-options icon-button tiny" data-action="edit-folder" data-id="${folder.id}" aria-label="Manage ${
      esc(folder.name)
    }">${icon("more")}</button></div><div class="folder-feeds ${closed ? "hidden" : ""}">${
      feeds.map(feedHTML).join("") || '<div class="folder-empty">No feeds yet</div>'
    }</div></div>`;
  }).join("");
  $("#feeds-nav").innerHTML = unfoldered + folders ||
    '<div class="sidebar-empty">Your favorite voices,<br>all in one quiet place.</div>';
  $("#scope-title").textContent = scopeTitle();
  $("#list-eyebrow").textContent = scope.kind === "saved"
    ? "WORTH KEEPING"
    : scope.kind === "folder"
    ? "YOUR COLLECTION"
    : "YOUR READING ROOM";
  renderListCount();
}
function renderListCount(): void {
  const count = scopeCount();
  $("#article-count").textContent = search
    ? `${articles.length}${hasMore ? "+" : ""} results`
    : `${count.toLocaleString()} ${
      scope.kind === "feed" || scope.kind === "folder" || scope.kind === "unread"
        ? "unread"
        : count === 1
        ? "article"
        : "articles"
    }`;
  const toggle = $("#unread-toggle");
  toggle.classList.toggle("hidden", scope.kind === "unread");
  toggle.classList.toggle("active", unreadOnly);
  toggle.setAttribute("aria-pressed", String(unreadOnly));
}
function query(after?: ArticleSummary): ArticleQuery {
  return {
    feed_id: scope.kind === "feed" ? scope.id ?? null : null,
    folder_id: scope.kind === "folder" ? scope.id ?? null : null,
    unread_only: scope.kind === "unread" || unreadOnly,
    saved_only: scope.kind === "saved",
    search,
    limit: PAGE_SIZE,
    offset: 0,
    ...(after ? { before_date: after.published_at, before_id: after.id } : {}),
  };
}
async function updateLibrary(): Promise<void> {
  library = await invoke<Library>("get_library");
  renderSidebar();
}
function rowHTML(article: ArticleSummary): string {
  const active = selected?.id === article.id;
  const translated = translation.row(article);
  return `<div class="article-row ${article.is_read ? "read" : "unread"} ${
    active ? "selected" : ""
  }" data-article-id="${article.id}"><button class="article-select" data-action="select-article" data-id="${article.id}" ${
    active ? 'aria-current="true"' : ""
  }><div class="article-row-meta"><span class="mini-avatar hue-${article.feed_id % 5}">${
    esc(initial(article.feed_title))
  }</span><span class="article-source">${esc(article.feed_title)}</span><time datetime="${
    esc(article.published_at)
  }">${
    esc(relativeDate(article.published_at))
  }</time></div><div class="article-row-title"><span class="unread-dot ${
    article.is_read ? "invisible" : ""
  }" ${article.is_read ? 'aria-hidden="true"' : 'aria-label="Unread"'}></span><h2>${
    esc(translated?.title || article.title || "Untitled article")
  }</h2></div><p class="article-excerpt">${
    esc(translated?.summary || article.summary || "Open this article to start reading.")
  }</p><div class="article-row-bottom"><span>${
    article.author ? esc(article.author) : article.has_full_content ? "Full article available" : ""
  }</span>${
    article.reading_progress > .02 && article.reading_progress < .98
      ? '<span class="in-progress">In progress</span>'
      : ""
  }</div></button><button class="row-save icon-button tiny ${
    article.is_saved ? "is-saved" : ""
  }" data-action="row-save" data-id="${article.id}" aria-label="${
    article.is_saved ? "Unsave" : "Save"
  } article" aria-pressed="${article.is_saved}" title="${
    article.is_saved ? "Remove from saved" : "Save for later"
  }">${icon("saved")}</button></div>`;
}
function renderArticles(preserveScroll = false): void {
  const list = $("#article-list");
  const top = preserveScroll ? list.scrollTop : 0;
  if (!articles.length) {
    const isNew = !library.feeds.length && !library.article_count;
    list.innerHTML = `<div class="list-empty"><div class="empty-symbol">${
      icon(isNew ? "feed" : scope.kind === "saved" ? "saved" : search ? "search" : "check")
    }</div><h2>${
      isNew
        ? "Make room for good reading."
        : search
        ? "No matching articles"
        : scope.kind === "saved"
        ? "Keep something good."
        : (scope.kind === "unread" || unreadOnly)
        ? "You’re all caught up."
        : "A quiet moment."
    }</h2><p>${
      isNew
        ? "Bring your favorite blogs, journals, and newsletters together."
        : search
        ? "Try a different word or a broader view of your library."
        : scope.kind === "saved"
        ? "Save articles you want to come back to. They’ll stay here, even after cleanup."
        : (scope.kind === "unread" || unreadOnly)
        ? "There’s nothing new here. Take your time, or explore your other feeds."
        : "Add a feed or refresh to find something worth your attention."
    }</p>${
      isNew
        ? '<button class="primary-button" data-action="subscribe">Add your first feed</button><button class="text-button" data-action="import">Import an OPML file</button>'
        : search
        ? '<button class="text-button" data-action="clear-search">Clear search</button>'
        : '<button class="text-button" data-action="refresh">Check for new articles</button>'
    }</div>`;
  } else {
    const virtual = articles.length > 120;
    virtualStart = virtual ? Math.max(0, Math.floor(top / ROW_HEIGHT) - 5) : 0;
    virtualEnd = virtual
      ? Math.min(articles.length, virtualStart + Math.ceil(list.clientHeight / ROW_HEIGHT) + 12)
      : articles.length;
    const focused =
      document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
        ? { id: document.activeElement.dataset.id, action: document.activeElement.dataset.action }
        : null;
    list.innerHTML = (virtualStart
      ? `<div class="virtual-spacer" style="height:${
        virtualStart * ROW_HEIGHT
      }px" aria-hidden="true"></div>`
      : "") +
      articles.slice(virtualStart, virtualEnd).map(rowHTML).join("") + (virtualEnd < articles.length
        ? `<div class="virtual-spacer" style="height:${
          (articles.length - virtualEnd) * ROW_HEIGHT
        }px" aria-hidden="true"></div>`
        : "") +
      (hasMore
        ? '<button class="load-more" data-action="load-more">Load more articles</button>'
        : '<div class="list-end">You’re at the beginning.</div>');
    if (focused?.id && focused.action) {
      list.querySelector<HTMLElement>(
        `[data-id="${Number(focused.id)}"][data-action="${
          focused.action === "row-save" ? "row-save" : "select-article"
        }"]`,
      )?.focus({ preventScroll: true });
    }
  }
  list.scrollTop = top;
  renderListCount();
  schedulePreviews();
}
function schedulePreviews(): void {
  const list = $("#article-list");
  const first = Math.max(0, Math.floor(list.scrollTop / ROW_HEIGHT) - 3);
  translation.previews(
    articles.slice(first, first + Math.ceil(list.clientHeight / ROW_HEIGHT) + 16),
  );
}
async function loadArticles(keepSelection = true): Promise<void> {
  const generation = ++listGeneration;
  loadingList = true;
  hasMore = false;
  $("#article-list").setAttribute("aria-busy", "true");
  try {
    const found = await invoke<ArticleSummary[]>("get_articles", { query: query() });
    if (generation !== listGeneration) return;
    if (refreshedPreviews) {
      translation.resetList();
      refreshedPreviews = false;
    }
    articles = found;
    hasMore = found.length === PAGE_SIZE;
    if (!keepSelection) clearReader();
    renderArticles();
  } catch (error) {
    if (generation === listGeneration) toast(errorText(error), "error");
  } finally {
    if (generation === listGeneration) {
      loadingList = false;
      $("#article-list").removeAttribute("aria-busy");
    }
  }
}
async function loadMore(): Promise<void> {
  if (loadingList || !hasMore) return;
  loadingList = true;
  const generation = listGeneration;
  const loadButton = document.querySelector(".load-more");
  if (loadButton) loadButton.textContent = "Loading…";
  try {
    const found = await invoke<ArticleSummary[]>("get_articles", { query: query(articles.at(-1)) });
    if (generation !== listGeneration) return;
    const existing = new Set(articles.map((a) => a.id));
    articles.push(...found.filter((a) => !existing.has(a.id)));
    hasMore = found.length === PAGE_SIZE;
    renderArticles(true);
  } catch (error) {
    toast(errorText(error), "error");
  } finally {
    if (generation === listGeneration) loadingList = false;
  }
}
async function selectScope(next: Scope): Promise<void> {
  reader.flush();
  scope = next;
  newArticleCount = 0;
  renderNewBanner();
  if (next.kind === "unread") unreadOnly = false;
  renderSidebar();
  clearReader();
  await loadArticles();
  persistSession();
}
function updateRow(id: number): void {
  const article = articles.find((a) => a.id === id);
  const row = document.querySelector(`[data-article-id="${id}"]`);
  if (article && row) {
    const template = document.createElement("template");
    template.innerHTML = rowHTML(article);
    row.replaceWith(template.content);
  }
}
async function selectArticle(id: number, focus = false): Promise<void> {
  reader.flush();
  const generation = ++selectionGeneration;
  try {
    const article = await invoke<Article>("get_article", { id });
    if (generation !== selectionGeneration) return;
    const oldId = selected?.id;
    selected = article;
    showingFull = true;
    if (oldId) updateRow(oldId);
    updateRow(id);
    $("#reader-empty").classList.add("hidden");
    $("#reader-content").classList.remove("hidden");
    $("#reader-footer").classList.remove("hidden");
    reader.render(article, settings);
    renderReaderToolbar();
    void translation.opened();
    updateReadingStatus();
    persistSession();
    if (focus) reader.focus();
    if (!article.is_read) {
      await invoke("set_article_state", { ids: [id], isRead: true, isSaved: null });
      article.is_read = true;
      const row = articles.find((a) => a.id === id);
      if (row) row.is_read = true;
      if (generation === selectionGeneration) renderReaderToolbar();
      updateRow(id);
      await updateLibrary();
    }
    if (generation !== selectionGeneration) return;
    void invoke<Article>("cache_article", { id }).then((cached) => {
      if (generation !== selectionGeneration || selected?.id !== id) return;
      cached.reading_progress = selected.reading_progress;
      selected = cached;
      reader.render(cached, settings, showingFull, true, translation.view);
      updateReadingStatus();
    }).catch(() => {/* Feed text remains readable when the network is unavailable. */});
  } catch (error) {
    toast(errorText(error), "error");
  }
}
function clearReader(): void {
  selectionGeneration++;
  translation.clear();
  reader.clear();
  selected = null;
  $("#reader-content").classList.add("hidden");
  $("#reader-footer").classList.add("hidden");
  $("#reader-empty").classList.remove("hidden");
  $("#reader-empty").innerHTML =
    `<div class="reading-room"><div class="room-art" aria-hidden="true"><div class="art-sun"></div><div class="art-line line-one"></div><div class="art-line line-two"></div><div class="art-leaf leaf-one"></div><div class="art-leaf leaf-two"></div><div class="art-leaf leaf-three"></div><div class="art-stem"></div><div class="art-vase"></div><div class="art-book book-one"></div><div class="art-book book-two"></div></div><div class="eyebrow">A LITTLE LESS NOISE</div><h2>Your own corner<br>of the internet.</h2><p>${
      library.feeds.length
        ? "Choose an article, settle in, and enjoy the read."
        : "Follow the voices you love. Read at your own pace.\nEverything stays right here on your Mac."
    }</p><div class="quiet-rule"></div><span class="reader-shortcut"><kbd>J</kbd> next article <span>·</span> <kbd>K</kbd> previous</span></div>`;
  renderReaderToolbar();
}
function renderReaderToolbar(): void {
  if (!selected) {
    $("#reader-left-tools").innerHTML =
      '<span class="reader-idle-label">A little space to read.</span>';
    $("#reader-right-tools").innerHTML = button("appearance", "Reading appearance", "text");
    return;
  }
  $("#reader-left-tools").innerHTML = `${
    button(
      "toggle-read",
      `${selected.is_read ? "Mark unread" : "Mark read"} (M)`,
      selected.is_read ? "check" : "unread",
      `icon-button ${selected.is_read ? "muted" : ""}`,
    )
  }${
    button(
      "toggle-save",
      `${selected.is_saved ? "Remove from saved" : "Save for later"} (S)`,
      "saved",
      `icon-button ${selected.is_saved ? "is-saved" : ""}`,
      `aria-pressed="${selected.is_saved}"`,
    )
  }<span class="toolbar-divider"></span><button class="full-article-button ${
    selected.full_content && showingFull ? "active" : ""
  }" data-action="extract" title="${
    selected.full_content ? "Switch article version" : "Extract the full article locally (E)"
  }">${icon("all")}<span>${
    selected.full_content ? (showingFull ? "Full article" : "Feed article") : "Full article"
  }</span>${selected.full_content ? icon("down") : ""}</button>`;
  $("#reader-right-tools").innerHTML = `${
    button(
      "translation",
      "Translate article (T)",
      "translate",
      "icon-button" + (translation.view ? " is-translating" : ""),
    )
  }${button("appearance", "Reading appearance", "text")}${
    button("open-original", "Open original website (O)", "external")
  }`;
}
function updateReadingStatus(): void {
  if (!selected) return;
  const progress = selected.reading_progress || 0;
  $("#reading-status").textContent = `${
    selected.full_content && showingFull ? "Full article" : "Feed article"
  } · Available offline${progress > .02 ? ` · ${Math.round(progress * 100)}%` : ""}`;
}
async function toggleState(id: number, kind: "read" | "saved"): Promise<void> {
  const article = selected?.id === id ? selected : articles.find((a) => a.id === id);
  if (!article) return;
  const value = !(kind === "read" ? article.is_read : article.is_saved);
  await invoke("set_article_state", {
    ids: [id],
    isRead: kind === "read" ? value : null,
    isSaved: kind === "saved" ? value : null,
  });
  for (const entry of articles) {
    if (entry.id === id) {
      if (kind === "read") entry.is_read = value;
      else entry.is_saved = value;
    }
  }
  if (selected?.id === id) {
    if (kind === "read") selected.is_read = value;
    else selected.is_saved = value;
    renderReaderToolbar();
  }
  updateRow(id);
  await updateLibrary();
  toast(
    kind === "read"
      ? (value ? "Marked as read" : "Marked as unread")
      : value
      ? "Saved for later"
      : "Removed from saved",
    "success",
    "Undo",
    () => void undo(),
  );
}
async function undo(): Promise<void> {
  try {
    const changed = await invoke<number>("undo");
    await updateLibrary();
    await loadArticles();
    if (selected) {
      selected = await invoke<Article>("get_article", { id: selected.id });
      renderReaderToolbar();
    }
    toast(
      changed
        ? `Undid changes to ${changed === 1 ? "1 article" : `${changed} articles`}`
        : "Nothing to undo",
    );
  } catch (error) {
    toast(errorText(error), "error");
  }
}
function renderNewBanner(): void {
  $("#new-articles").classList.toggle("hidden", newArticleCount === 0);
  $("#new-articles span").textContent = `${newArticleCount} new ${
    newArticleCount === 1 ? "article" : "articles"
  } — show latest`;
}
async function refresh(manual = true, feedId: number | null = null): Promise<void> {
  if (refreshing || !library.feeds.length) {
    if (manual && !library.feeds.length) showSubscribe();
    return;
  }
  refreshing = true;
  $(".sync-status").classList.add("refreshing");
  $("#sync-label").textContent = "Checking your feeds…";
  try {
    const report = await invoke<RefreshReport>("refresh_feeds", { feedId });
    // An author can edit a title or excerpt without changing the article ID.
    // Keep the visible list stable until it next loads from the database.
    refreshedPreviews = true;
    await updateLibrary();
    lastRefresh = new Date();
    if (report.added) {
      if (articles.length) {
        newArticleCount += report.added;
        renderNewBanner();
      } else await loadArticles();
    }
    if (report.errors.length) {
      toast(
        `${report.errors.length} ${
          report.errors.length === 1 ? "feed couldn’t" : "feeds couldn’t"
        } refresh`,
        "error",
        "Details",
        () => showErrors("Refresh details", report.errors),
      );
    } else if (manual) {
      toast(
        report.added
          ? `${report.added} new ${report.added === 1 ? "article" : "articles"}`
          : "Your feeds are up to date",
        "success",
      );
    }
  } catch (error) {
    if (manual) toast(errorText(error), "error");
  } finally {
    refreshing = false;
    $(".sync-status").classList.remove("refreshing");
    $("#sync-label").textContent = lastRefresh
      ? `Updated ${lastRefresh.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : "All on your Mac";
  }
}
function scheduleRefresh(): void {
  window.clearInterval(refreshTimer);
  const minutes = Number(settings["ui.refresh_minutes"] ?? "30");
  if (minutes >= 5) {
    refreshTimer = window.setInterval(() => {
      if (navigator.onLine) void refresh(false);
    }, minutes * 60_000);
  }
}
function navigateArticle(direction: number): void {
  if (!articles.length) return;
  const current = articles.findIndex((a) => a.id === selected?.id);
  const index = current < 0
    ? (direction > 0 ? 0 : articles.length - 1)
    : Math.min(articles.length - 1, Math.max(0, current + direction));
  const article = articles[index];
  if (!article) return;
  void selectArticle(article.id);
  const list = $("#article-list");
  if (index * ROW_HEIGHT < list.scrollTop) list.scrollTop = index * ROW_HEIGHT;
  else if ((index + 1) * ROW_HEIGHT > list.scrollTop + list.clientHeight) {
    list.scrollTop = (index + 1) * ROW_HEIGHT - list.clientHeight;
  }
  if (articles.length > 120) renderArticles(true);
  if (index >= articles.length - 4 && hasMore) void loadMore();
}
function handleKeyboard(event: KeyboardEvent): void {
  const target = event.target as HTMLElement;
  const input = target?.matches?.("input,textarea,select,[contenteditable]");
  const mod = event.metaKey || event.ctrlKey;
  if ($<HTMLDialogElement>("#modal").open) return;
  if (mod && event.key.toLowerCase() === "f") {
    event.preventDefault();
    $<HTMLInputElement>("#search-input").focus();
    $<HTMLInputElement>("#search-input").select();
    return;
  }
  if (mod && event.key === ",") {
    event.preventDefault();
    showSettings();
    return;
  }
  if (mod && event.key.toLowerCase() === "n") {
    event.preventDefault();
    showSubscribe();
    return;
  }
  if (mod && event.key.toLowerCase() === "r") {
    event.preventDefault();
    void refresh();
    return;
  }
  if (input) {
    if (event.key === "Escape") {
      if (target.id === "search-input") {
        event.preventDefault();
        $<HTMLInputElement>("#search-input").value = "";
        search = "";
        void loadArticles();
        persistSession();
      }
      (target as HTMLInputElement).blur();
    }
    return;
  }
  if (mod && event.key.toLowerCase() === "z") {
    event.preventDefault();
    void undo();
    return;
  }
  if (mod && event.shiftKey && event.key.toLowerCase() === "u") {
    event.preventDefault();
    showMarkRead();
    return;
  }
  if (mod || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === "j") {
    event.preventDefault();
    navigateArticle(1);
  } else if (key === "k") {
    event.preventDefault();
    navigateArticle(-1);
  } else if (key === "s" && selected) {
    event.preventDefault();
    void safely(() => toggleState(selected!.id, "saved"));
  } else if (key === "m" && selected) {
    event.preventDefault();
    void safely(() => toggleState(selected!.id, "read"));
  } else if (key === "o" && selected) {
    event.preventDefault();
    openExternal(selected.url);
  } else if (key === "e" && selected) {
    event.preventDefault();
    void extractArticle();
  } else if (key === "t" && selected) {
    event.preventDefault();
    void safely(() => translation.toggle());
  } else if (key === " ") {
    event.preventDefault();
    reader.scroll((event.shiftKey ? -1 : 1) * $("#reader-content").clientHeight * .85);
  } else if (key === "?") {
    event.preventDefault();
    showShortcuts();
  } else if (key === "escape") {
    $<HTMLInputElement>("#search-input").value = "";
    search = "";
    void loadArticles();
  }
}
async function handleAppClick(event: MouseEvent): Promise<void> {
  const target = (event.target as Element).closest<HTMLElement>("[data-action],[data-scope]");
  if (!target) return;
  const id = Number(target.dataset.id);
  if (target.dataset.scope) {
    await selectScope({
      kind: target.dataset.scope as Scope["kind"],
      ...(target.dataset.id ? { id } : {}),
    });
    return;
  }
  await safely(async () => {
    switch (target.dataset.action) {
      case "subscribe":
        showSubscribe();
        break;
      case "refresh":
        await refresh();
        break;
      case "settings":
        showSettings();
        break;
      case "appearance":
        showAppearance();
        break;
      case "translation":
        await translation.dialog();
        break;
      case "select-article":
        await selectArticle(id);
        break;
      case "row-save":
        await toggleState(id, "saved");
        break;
      case "toggle-save":
        if (selected) await toggleState(selected.id, "saved");
        break;
      case "toggle-read":
        if (selected) await toggleState(selected.id, "read");
        break;
      case "open-original":
        if (selected) openExternal(selected.url);
        break;
      case "extract":
        await extractArticle();
        break;
      case "toggle-unread":
        unreadOnly = !unreadOnly;
        renderListCount();
        await loadArticles();
        persistSession();
        break;
      case "clear-search":
        search = "";
        $<HTMLInputElement>("#search-input").value = "";
        await loadArticles();
        break;
      case "show-new":
        newArticleCount = 0;
        renderNewBanner();
        await loadArticles();
        break;
      case "load-more":
        await loadMore();
        break;
      case "scope-menu":
        showScopeMenu();
        break;
      case "new-folder":
        showFolder();
        break;
      case "edit-folder":
        showFolder(id);
        break;
      case "edit-feed":
        showFeed(id);
        break;
      case "collapse-folder":
        collapsedFolders.has(id) ? collapsedFolders.delete(id) : collapsedFolders.add(id);
        renderSidebar();
        break;
      case "import":
        await importOPML();
        break;
      case "previous":
        navigateArticle(-1);
        break;
      case "next":
        navigateArticle(1);
        break;
    }
  });
}
async function safely(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    toast(errorText(error), "error");
  }
}
function openExternal(url: string): void {
  if (!/^https?:\/\//i.test(url)) {
    toast("This article doesn’t have a web address.", "error");
    return;
  }
  void safely(() => invoke("open_external", { url }));
}
function toast(message: string, kind = "info", action?: string, callback?: () => void): void {
  window.clearTimeout(toastTimer);
  $("#toast-region").innerHTML = `<div class="toast ${kind}">${
    icon(kind === "error" ? "warning" : "check")
  }<span>${esc(message)}</span>${
    action ? `<button id="toast-action">${esc(action)}</button>` : ""
  }<button class="toast-dismiss" aria-label="Dismiss notification">${icon("close")}</button></div>`;
  document.querySelector("#toast-action")?.addEventListener("click", () => {
    $("#toast-region").replaceChildren();
    callback?.();
  });
  document.querySelector(".toast-dismiss")?.addEventListener(
    "click",
    () => $("#toast-region").replaceChildren(),
  );
  toastTimer = window.setTimeout(
    () => $("#toast-region").replaceChildren(),
    kind === "error" ? 12_000 : 6500,
  );
}
function modal(title: string, body: string, wide = false): number {
  const dialog = $<HTMLDialogElement>("#modal");
  if (!dialog.open) lastFocus = document.activeElement as HTMLElement;
  const generation = ++dialogGeneration;
  dialog.className = wide ? "wide-modal" : "";
  dialog.innerHTML = `<div class="modal-heading"><h2 id="modal-title">${esc(title)}</h2>${
    button("close-modal", "Close", "close")
  }</div>${body}`;
  if (!dialog.open) dialog.showModal();
  requestAnimationFrame(() =>
    dialog.querySelector<HTMLElement>("[autofocus],input,select,button.primary-button")?.focus()
  );
  return generation;
}
function closeModal(): void {
  $<HTMLDialogElement>("#modal").close();
}
function formError(message: string): void {
  const element = document.querySelector("#form-error");
  if (element) {
    element.textContent = message;
    element.classList.remove("hidden");
  } else toast(message, "error");
}
function folderOptions(value: number | null): string {
  return `<option value="">No folder</option>${
    library.folders.map((f) =>
      `<option value="${f.id}" ${f.id === value ? "selected" : ""}>${esc(f.name)}</option>`
    ).join("")
  }`;
}
function initial(value: string): string {
  return value.trim().slice(0, 1).toLocaleUpperCase() || "S";
}
function relativeDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
  });
}

async function boot(): Promise<void> {
  try {
    [library, settings] = await Promise.all([
      invoke<Library>("get_library"),
      invoke<Settings>("get_settings"),
    ]);
    applyTheme();
    shell();
    let session: {
      scope?: Scope;
      unreadOnly?: boolean;
      selectedId?: number;
      listTop?: number;
      loadedCount?: number;
      search?: string;
    } = {};
    try {
      session = JSON.parse(settings["ui.session"] || "{}");
    } catch { /* A stale session should never prevent launch. */ }
    if (
      session.scope && ["all", "unread", "saved", "feed", "folder"].includes(session.scope.kind)
    ) scope = session.scope;
    if (
      scope.kind === "feed" && !library.feeds.some((f) => f.id === scope.id) ||
      scope.kind === "folder" && !library.folders.some((f) => f.id === scope.id)
    ) scope = { kind: "all" };
    unreadOnly = session.unreadOnly || false;
    search = session.search || "";
    $<HTMLInputElement>("#search-input").value = search;
    restoringSession = true;
    renderSidebar();
    clearReader();
    await loadArticles();
    const restoreCount = Math.min(
      20000,
      Math.max(PAGE_SIZE, Number(session.loadedCount) || PAGE_SIZE),
    );
    while (hasMore && articles.length < restoreCount) {
      const nextQuery = query(articles.at(-1));
      nextQuery.limit = Math.min(500, restoreCount - articles.length);
      const found = await invoke<ArticleSummary[]>("get_articles", { query: nextQuery });
      articles.push(...found);
      hasMore = found.length === nextQuery.limit;
      if (!found.length) break;
    }
    if (session.selectedId) await selectArticle(session.selectedId);
    renderArticles();
    if (session.listTop) {
      $("#article-list").scrollTop = session.listTop;
      renderArticles(true);
    }
    restoringSession = false;
    scheduleRefresh();
    if (library.feeds.length && navigator.onLine && settings["ui.refresh_minutes"] !== "0") {
      window.setTimeout(() => void refresh(false), 1500);
    }
  } catch (error) {
    $("#app").innerHTML =
      `<div class="launch-error">${mark}<h1>Still couldn’t open your library.</h1><p>${
        esc(errorText(error))
      }</p><button class="primary-button" id="retry-launch">Try again</button><small>Your reading data has not been changed.</small></div>`;
    $("#retry-launch").addEventListener("click", () => location.reload());
  }
}

// Dialog flows are kept below the reader state so each operation has one source of truth.
function showSubscribe(): void {
  const generation = modal(
    "Add a feed",
    `<p class="modal-description">A website or feed address is all you need. We’ll find the stories.</p><form id="discover-form"><label class="field-label" for="feed-url">Website or feed URL</label><div class="input-action"><input id="feed-url" type="text" inputmode="url" placeholder="https://your-favorite-blog.com" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus><button class="primary-button" id="discover-button" type="submit">Find feed ${
      icon("arrow")
    }</button></div><p id="form-error" class="form-error hidden" role="alert"></p></form><div id="feed-previews"></div><div class="modal-bottom-note">${
      icon("download")
    }<span>Already have subscriptions?</span><button class="text-button" id="import-instead">Import OPML</button></div>`,
    true,
  );
  $("#import-instead").addEventListener("click", () => {
    closeModal();
    void safely(importOPML);
  });
  $("#discover-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = $<HTMLInputElement>("#feed-url").value.trim();
    if (!url) return;
    const btn = $<HTMLButtonElement>("#discover-button");
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Looking…';
    $("#form-error").classList.add("hidden");
    $("#feed-previews").innerHTML =
      '<div class="discovery-loading">Finding the feed and a few recent stories…</div>';
    try {
      const previews = await invoke<FeedPreview[]>("discover_feeds", { url });
      if (generation !== dialogGeneration) return;
      if (!previews.length) {
        throw new Error("We couldn’t find a feed at that address. Try the direct RSS or Atom URL.");
      }
      $("#feed-previews").innerHTML = previews.map((preview, index) =>
        `<div class="feed-preview"><div class="preview-heading"><span class="preview-avatar hue-${
          index % 5
        }">${esc(initial(preview.title))}</span><div><h3>${
          esc(preview.title)
        }</h3><span class="preview-address">${esc(preview.url)}</span></div></div>${
          preview.description
            ? `<p class="preview-description">${esc(preview.description)}</p>`
            : ""
        }<div class="preview-stories"><div class="section-label">RECENT STORIES</div>${
          preview.articles.slice(0, 3).map((a) =>
            `<div class="preview-story"><span>${esc(a.title)}</span><time>${
              esc(relativeDate(a.published_at))
            }</time></div>`
          ).join("") || '<p class="subtle">This feed has no articles yet.</p>'
        }</div><div class="preview-actions"><label class="inline-field">Add to <select id="preview-folder-${index}" aria-label="Folder for ${
          esc(preview.title)
        }">${
          folderOptions(scope.kind === "folder" ? scope.id ?? null : null)
        }</select></label><button class="primary-button" data-subscribe-index="${index}">${
          icon("plus")
        } Add feed</button></div></div>`
      ).join("");
      for (
        const subscribeButton of $("#feed-previews").querySelectorAll<HTMLButtonElement>(
          "[data-subscribe-index]",
        )
      ) {
        subscribeButton.addEventListener("click", async () => {
          const index = Number(subscribeButton.dataset.subscribeIndex);
          const preview = previews[index];
          if (!preview) return;
          const folder = $<HTMLSelectElement>(`#preview-folder-${index}`).value;
          subscribeButton.disabled = true;
          subscribeButton.textContent = "Adding…";
          try {
            const id = await invoke<number>("subscribe", {
              url: preview.url,
              folderId: folder ? Number(folder) : null,
            });
            if (generation === dialogGeneration) closeModal();
            await updateLibrary();
            await selectScope({ kind: "feed", id });
            toast(`Added ${preview.title}`, "success");
          } catch (error) {
            if (generation === dialogGeneration) {
              formError(errorText(error));
              subscribeButton.disabled = false;
              subscribeButton.textContent = "Add feed";
            }
          }
        });
      }
    } catch (error) {
      if (generation === dialogGeneration) {
        $("#feed-previews").replaceChildren();
        formError(errorText(error));
      }
    } finally {
      if (generation === dialogGeneration) {
        btn.disabled = false;
        btn.innerHTML = `Find feed ${icon("arrow")}`;
      }
    }
  });
}
function showFolder(id?: number): void {
  const folder = library.folders.find((f) => f.id === id);
  modal(
    folder ? "Edit folder" : "A place for related voices",
    `<form id="folder-form"><label class="field-label" for="folder-name">Folder name</label><input id="folder-name" value="${
      esc(folder?.name || "")
    }" placeholder="Design, technology, slow Sundays…" maxlength="100" required autofocus><p id="form-error" class="form-error hidden" role="alert"></p><div class="modal-actions">${
      folder
        ? '<button type="button" class="danger-text" id="delete-folder">Delete folder</button>'
        : ""
    }<span class="spacer"></span><button type="button" class="secondary-button" data-action="close-modal">Cancel</button><button class="primary-button" type="submit">${
      folder ? "Save changes" : "Create folder"
    }</button></div></form>`,
  );
  $("#folder-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $<HTMLInputElement>("#folder-name").value.trim();
    if (!name) return;
    try {
      await invoke(folder ? "rename_folder" : "create_folder", folder ? { id, name } : { name });
      closeModal();
      await updateLibrary();
      toast(folder ? "Folder renamed" : "Folder created", "success");
    } catch (error) {
      formError(errorText(error));
    }
  });
  document.querySelector("#delete-folder")?.addEventListener("click", async () => {
    await safely(async () => {
      await invoke("delete_folder", { id });
      closeModal();
      if (scope.kind === "folder" && scope.id === id) scope = { kind: "all" };
      await updateLibrary();
      await loadArticles();
      toast("Folder removed. Its feeds are still in your library.");
    });
  });
}
function showFeed(id: number): void {
  const feed = library.feeds.find((f) => f.id === id);
  if (!feed) return;
  modal(
    "Feed settings",
    `<form id="feed-form"><label class="field-label" for="edit-feed-title">Name</label><input id="edit-feed-title" value="${
      esc(feed.title)
    }" maxlength="200" required autofocus><label class="field-label" for="edit-feed-folder">Folder</label><select id="edit-feed-folder">${
      folderOptions(feed.folder_id)
    }</select>${
      translation.feedField(id)
    }<label class="field-label">Feed address</label><div class="address-value">${
      esc(feed.url)
    }</div>${
      feed.error
        ? `<div class="feed-error-card">${
          icon("warning")
        }<div><strong>Couldn’t refresh this feed</strong><p>${
          esc(feed.error)
        }</p><button id="retry-feed" type="button" class="text-button">Try again</button></div></div>`
        : `<p class="subtle">${
          feed.last_checked
            ? `Last checked ${esc(new Date(feed.last_checked).toLocaleString())}`
            : "This feed hasn’t been refreshed yet."
        }</p>`
    }<p id="form-error" class="form-error hidden" role="alert"></p><div class="modal-actions"><button id="unsubscribe" class="danger-text" type="button">Unsubscribe…</button><span class="spacer"></span><button type="submit" class="primary-button">Save changes</button></div></form>`,
  );
  $("#feed-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = $<HTMLInputElement>("#edit-feed-title").value.trim();
    const folder = $<HTMLSelectElement>("#edit-feed-folder").value;
    const rule = $<HTMLSelectElement>("#feed-translation").value as FeedRule;
    try {
      await invoke("update_feed", { id, title, folderId: folder ? Number(folder) : null });
      await translation.saveFeed(id, rule);
      closeModal();
      await updateLibrary();
      await loadArticles();
      toast("Feed updated", "success");
    } catch (error) {
      formError(errorText(error));
    }
  });
  document.querySelector("#retry-feed")?.addEventListener("click", () => {
    closeModal();
    void refresh(true, id);
  });
  $("#unsubscribe").addEventListener(
    "click",
    () =>
      confirmAction(
        "Unsubscribe from this feed?",
        `“${feed.title}” will stop updating. Saved articles stay in your library. Other articles from this feed will be removed.`,
        "Unsubscribe",
        async () => {
          await invoke("delete_feed", { id });
          if (scope.kind === "feed" && scope.id === id) scope = { kind: "all" };
          if (selected?.feed_id === id && !selected.is_saved) clearReader();
          await updateLibrary();
          await loadArticles();
          toast("Unsubscribed. Your saved articles are safe.");
        },
        true,
      ),
  );
}
function confirmAction(
  title: string,
  description: string,
  label: string,
  action: () => Promise<unknown>,
  danger = false,
): void {
  const generation = modal(
    title,
    `<p class="modal-description">${
      esc(description)
    }</p><p id="form-error" class="form-error hidden" role="alert"></p><div class="modal-actions"><span class="spacer"></span><button class="secondary-button" data-action="close-modal">Cancel</button><button id="confirm-action" class="${
      danger ? "danger-button" : "primary-button"
    }">${esc(label)}</button></div>`,
  );
  $("#confirm-action").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("#confirm-action");
    btn.disabled = true;
    btn.textContent = "Working…";
    try {
      await action();
      if (generation === dialogGeneration) closeModal();
    } catch (error) {
      if (generation === dialogGeneration) {
        formError(errorText(error));
        btn.disabled = false;
        btn.textContent = label;
      }
    }
  });
}
function showMarkRead(): void {
  const targetQuery = query();
  confirmAction(
    "Mark this view as read?",
    `All articles in “${scopeTitle()}”${
      search ? ` matching “${search}”` : ""
    } will be marked as read. You can undo this.`,
    "Mark as read",
    async () => {
      const count = await invoke<number>("mark_scope_read", { query: targetQuery });
      for (const article of articles) article.is_read = true;
      if (selected && articles.some((a) => a.id === selected?.id)) {
        selected.is_read = true;
        renderReaderToolbar();
      }
      await updateLibrary();
      await loadArticles();
      toast(
        `${count} ${count === 1 ? "article" : "articles"} marked as read`,
        "success",
        "Undo",
        () => void undo(),
      );
    },
  );
}
function showScopeMenu(): void {
  modal(
    scopeTitle(),
    `<div class="action-list"><button id="scope-mark-read">${
      icon("checkall")
    }<span>Mark this view as read<small>Includes every matching article</small></span><kbd>⇧⌘U</kbd></button><button id="scope-refresh">${
      icon("refresh")
    }<span>Refresh ${scope.kind === "feed" ? "this feed" : "feeds"}</span><kbd>⌘R</kbd></button>${
      scope.kind === "feed"
        ? `<button id="scope-manage">${icon("settings")}<span>Feed settings</span></button>`
        : ""
    }<button id="scope-shortcuts">${
      icon("keyboard")
    }<span>Keyboard shortcuts</span><kbd>?</kbd></button></div>`,
  );
  $("#scope-mark-read").addEventListener("click", showMarkRead);
  $("#scope-refresh").addEventListener("click", () => {
    closeModal();
    void refresh(true, scope.kind === "feed" ? scope.id ?? null : null);
  });
  document.querySelector("#scope-manage")?.addEventListener("click", () => {
    if (scope.id) showFeed(scope.id);
  });
  $("#scope-shortcuts").addEventListener("click", showShortcuts);
}
async function extractArticle(): Promise<void> {
  if (!selected) return;
  if (selected.full_content) {
    showingFull = !showingFull;
    reader.render(selected, settings, showingFull);
    void translation.opened(true);
    renderReaderToolbar();
    updateReadingStatus();
    return;
  }
  const id = selected.id;
  const generation = selectionGeneration;
  const btn = document.querySelector<HTMLButtonElement>(".full-article-button");
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>Loading article…</span>';
  }
  try {
    const article = await invoke<Article>("extract_article", { id });
    if (generation !== selectionGeneration) return;
    selected = article;
    showingFull = true;
    reader.render(article, settings);
    void translation.opened(true);
    renderReaderToolbar();
    updateReadingStatus();
    const row = articles.find((a) => a.id === id);
    if (row) row.has_full_content = true;
    updateRow(id);
    toast("Full article is ready for offline reading", "success");
  } catch (error) {
    if (generation === selectionGeneration) renderReaderToolbar();
    toast(errorText(error), "error", "Open original", () => {
      if (selected?.id === id) openExternal(selected.url);
    });
  }
}

function appearanceFields(): string {
  return `<div class="settings-section"><h3>Appearance</h3><div class="theme-choices" role="group" aria-label="Appearance mode">${
    ([["light", "Light", "sun"], ["dark", "Dark", "moon"], [
      "system",
      "System",
      "monitor",
    ]] as const).map(([value, label, glyph]) =>
      `<button class="theme-choice ${
        (settings["ui.theme"] || "system") === value ? "selected" : ""
      }" data-theme-choice="${value}" aria-pressed="${
        (settings["ui.theme"] || "system") === value
      }">${icon(glyph)}<span>${label}</span></button>`
    ).join("")
  }</div>
    <div class="palette-choices" role="group" aria-label="Color theme">${
    Object.entries(palettes).map(([id, name]) => {
      const active = paletteId(settings["ui.palette"]) === id;
      return `<button type="button" class="palette-choice" data-palette-choice="${id}" aria-pressed="${active}">
          <span class="palette-swatch" data-swatch="${id}" aria-hidden="true">
            <span class="palette-page">Aa</span><span class="palette-check">${icon("check")}</span>
          </span>
          <span>${name}</span></button>`;
    }).join("")
  }</div></div><div class="settings-section"><h3>Reading</h3><div class="setting-row"><label for="reader-font">Typeface</label><select id="reader-font" data-setting="ui.font"><option value="serif" ${
    settings["ui.font"] !== "sans" ? "selected" : ""
  }>Literary serif</option><option value="sans" ${
    settings["ui.font"] === "sans" ? "selected" : ""
  }>System sans</option></select></div><div class="setting-row"><label for="reader-size">Text size</label><div class="size-control"><button id="font-smaller" aria-label="Smaller text">A−</button><output id="font-size-value">${
    Number(settings["ui.font_size"]) || 20
  } px</output><button id="font-larger" aria-label="Larger text">A+</button></div></div><div class="setting-row"><label for="reader-width">Line width</label><select id="reader-width" data-setting="ui.line_width">${
    ["narrow", "comfortable", "wide"].map((value) =>
      `<option value="${value}" ${
        (settings["ui.line_width"] || "comfortable") === value ? "selected" : ""
      }>${value[0]?.toUpperCase()}${value.slice(1)}</option>`
    ).join("")
  }</select></div><div class="type-preview" id="type-preview">A good story deserves<br>a little room to breathe.</div></div>`;
}
function wireAppearance(): void {
  const preview = () => {
    const element = $("#type-preview");
    element.style.fontFamily = settings["ui.font"] === "sans"
      ? "-apple-system, sans-serif"
      : '"Iowan Old Style", Palatino, Georgia, serif';
    element.style.fontSize = `${Number(settings["ui.font_size"]) || 20}px`;
  };
  const change = async (key: string, value: string) => {
    settings[key] = value;
    applyTheme();
    reader.rerender(settings);
    preview();
    await invoke("set_setting", { key, value });
  };
  paintSwatches();
  for (const key of ["theme", "palette"]) {
    const attr = `data-${key}-choice`;
    const choices = document.querySelectorAll<HTMLButtonElement>(`[${attr}]`);
    for (const choice of choices) {
      choice.addEventListener("click", () => {
        const value = choice.getAttribute(attr)!;
        if (choice.getAttribute("aria-pressed") === "true") return;
        for (const other of choices) {
          other.classList.toggle("selected", other === choice);
          other.setAttribute("aria-pressed", String(other === choice));
        }
        void safely(() => change(`ui.${key}`, value));
      });
    }
  }
  for (const field of document.querySelectorAll<HTMLSelectElement>("[data-setting]")) {
    field.addEventListener(
      "change",
      () => void safely(() => change(field.dataset.setting!, field.value)),
    );
  }
  const resize = (delta: number): void => {
    const size = Math.max(15, Math.min(28, (Number(settings["ui.font_size"]) || 20) + delta));
    $("#font-size-value").textContent = `${size} px`;
    void safely(() => change("ui.font_size", String(size)));
  };
  $("#font-smaller").addEventListener("click", () => resize(-1));
  $("#font-larger").addEventListener("click", () => resize(1));
  preview();
}
function showAppearance(): void {
  modal("Make yourself comfortable", appearanceFields());
  $("#modal").classList.add("appearance-modal");
  wireAppearance();
}
function showSettings(): void {
  modal(
    "Settings",
    `<div class="settings-intro"><div class="settings-brand">${mark}<div><strong>Still</strong><span>Your personal reading room.</span></div></div><span class="local-badge">Local by design</span></div>${appearanceFields()}<div class="settings-section"><h3>Your library</h3><div class="setting-row"><label for="refresh-interval">Check for new articles<small>While Still is open</small></label><select id="refresh-interval">${
      [["0", "Manually"], ["15", "Every 15 minutes"], ["30", "Every 30 minutes"], [
        "60",
        "Every hour",
      ], ["180", "Every 3 hours"]].map(([value, label]) =>
        `<option value="${value}" ${
          (settings["ui.refresh_minutes"] || "30") === value ? "selected" : ""
        }>${label}</option>`
      ).join("")
    }</select></div><div class="setting-row"><div>Subscriptions<small>Move your feeds between readers</small></div><div class="button-pair"><button id="settings-import" class="secondary-button small">Import OPML</button><button id="settings-export" class="secondary-button small">Export</button></div></div><div class="setting-row"><div>Complete backup<small>Articles, subscriptions, saved items & settings</small></div><button id="settings-backup" class="secondary-button small">Create backup…</button></div><div class="setting-row"><div>Restore a backup<small>Replace this library with a previous backup</small></div><button id="settings-restore" class="secondary-button small">Restore…</button></div><div class="setting-row"><div>Clean up old articles<small>Remove read articles older than 30 days.<br>Saved articles are always kept.</small></div><button id="settings-cleanup" class="secondary-button small">Clean up…</button></div></div><div class="settings-footer"><button id="settings-shortcuts" class="text-button">${
      icon("keyboard")
    } Keyboard shortcuts</button><span>No account. No cloud. Just your reading.</span></div>`,
    true,
  );
  wireAppearance();
  const translationSection = document.createElement("div");
  translationSection.className = "settings-section translation-settings";
  document.querySelector("#refresh-interval")!.closest(".settings-section")!.before(
    translationSection,
  );
  void translation.settingsSection(translationSection);
  $("#refresh-interval").addEventListener("change", () =>
    void safely(async () => {
      const value = $<HTMLSelectElement>("#refresh-interval").value;
      settings["ui.refresh_minutes"] = value;
      await invoke("set_setting", { key: "ui.refresh_minutes", value });
      scheduleRefresh();
    }));
  $("#settings-import").addEventListener("click", () => {
    closeModal();
    void safely(importOPML);
  });
  $("#settings-export").addEventListener("click", () =>
    void safely(async () => {
      if (await invoke<boolean>("export_opml")) toast("Subscriptions exported", "success");
    }));
  $("#settings-backup").addEventListener("click", () =>
    void safely(async () => {
      reader.flush();
      await progressWrites;
      if (await invoke<boolean>("create_backup")) {
        toast("Your complete library has been backed up", "success");
      }
    }));
  $("#settings-restore").addEventListener(
    "click",
    () =>
      confirmAction(
        "Restore your library?",
        "Choose a Still backup to replace your current library. A safety copy of your current library is created automatically before restoring.",
        "Choose backup…",
        async () => {
          clearReader();
          await progressWrites;
          if (await invoke<boolean>("restore_backup")) {
            translation.resetList();
            scope = { kind: "all" };
            search = "";
            unreadOnly = false;
            $<HTMLInputElement>("#search-input").value = "";
            settings = await invoke<Settings>("get_settings");
            applyTheme();
            await updateLibrary();
            clearReader();
            await loadArticles();
            scheduleRefresh();
            toast("Library restored", "success");
          }
        },
        true,
      ),
  );
  $("#settings-cleanup").addEventListener(
    "click",
    () =>
      confirmAction(
        "A little spring cleaning?",
        "Read articles older than 30 days will be removed from this Mac. Unread and saved articles will stay. This cannot be undone.",
        "Clean up",
        async () => {
          const count = await invoke<number>("cleanup_cache", { days: 30 });
          await updateLibrary();
          await loadArticles();
          if (selected) {
            try {
              await invoke("get_article", { id: selected.id });
            } catch {
              clearReader();
            }
          }
          toast(`Removed ${count} old ${count === 1 ? "article" : "articles"}`, "success");
        },
      ),
  );
  $("#settings-shortcuts").addEventListener("click", showShortcuts);
}
async function importOPML(): Promise<void> {
  if (importing) {
    toast("Your subscriptions are already importing");
    return;
  }
  importing = true;
  toast("Choose an OPML file to import");
  try {
    const result = await invoke<{ imported: number; errors: string[] }>("import_opml");
    await updateLibrary();
    await loadArticles();
    if (result.errors.length) showErrors(`Imported ${result.imported} feeds`, result.errors);
    else if (result.imported) {
      toast(`Imported ${result.imported} ${result.imported === 1 ? "feed" : "feeds"}`, "success");
    } else toast("No new feeds were imported");
  } finally {
    importing = false;
    if (!refreshing) $("#sync-label").textContent = "All on your Mac";
  }
}
function showErrors(title: string, errors: string[]): void {
  modal(
    title,
    `<p class="modal-description">Your existing articles are still available. You can retry a feed from its settings.</p><div class="error-list">${
      errors.map((error) => `<div>${icon("warning")}<p>${esc(error)}</p></div>`).join("")
    }</div><div class="modal-actions"><span class="spacer"></span><button class="primary-button" data-action="close-modal">Done</button></div>`,
    true,
  );
}
function showShortcuts(): void {
  modal(
    "Stay in the flow",
    `<p class="modal-description">A few keys, and the rest is just reading.</p><div class="shortcut-list">${
      [
        ["Next / previous article", "J / K"],
        ["Scroll down / up", "Space / ⇧Space"],
        ["Save / unsave article", "S"],
        ["Mark read / unread", "M"],
        ["Load full article", "E"],
        ["Translate / show original", "T"],
        ["Open original website", "O"],
        ["Search articles", "⌘F"],
        ["Add a feed", "⌘N"],
        ["Refresh feeds", "⌘R"],
        ["Mark current view as read", "⇧⌘U"],
        ["Undo read / saved changes", "⌘Z"],
        ["Settings", "⌘,"],
        ["Show these shortcuts", "?"],
      ].map(([label, key]) => `<div><span>${label}</span><kbd>${key}</kbd></div>`).join("")
    }</div>`,
  );
}

void boot();
