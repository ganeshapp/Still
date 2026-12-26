// UI integration fixtures only. The WKWebView host injects this before dist/app.js.
// A dictionary and controlled responses test UI behavior, never translation quality.
(() => {
  "use strict";
  const scenario = window.stillScenario;
  const bridge = window.webkit.messageHandlers.translationTest;
  const checks = [], errors = [], snapshots = [], calls = [];
  const supported = [
    { code: "zh-Hans", name: "Chinese", bytes: 74481402 },
    { code: "ko", name: "Korean", bytes: 118852077 },
  ];
  const settings = {
    "ui.theme": scenario === "compact" ? "dark" : "light",
    "ui.refresh_minutes": "0",
    "translation.target": "de", // A preference left over from an older library.
  };
  const feeds = ["技术手记", "서울 산책", "Field Notes"].map((title, i) => ({
    id: i + 1,
    title,
    description: "",
    folder_id: null,
    url: "https://example.invalid/feed/" + i,
    site_url: "https://example.invalid/",
    last_checked: null,
    error: null,
  }));
  function article(id, feed, title, summary, content) {
    return {
      id,
      feed_id: feed,
      feed_title: feeds[feed - 1].title,
      title,
      summary,
      content,
      full_content: null,
      has_full_content: false,
      url: "https://example.invalid/articles/" + id,
      author: "",
      published_at: new Date(Date.now() - id * 60 * 1000).toISOString(),
      is_read: false,
      is_saved: false,
      reading_progress: 0,
    };
  }
  const data = [
    article(
      101,
      1,
      "在本地阅读技术文章",
      "本周我们看看离线阅读和搜索功能。",
      '<p>本周我们看看离线阅读和搜索功能。</p><p>打开<a href="https://example.invalid/manual">阅读指南</a>了解更多。</p>' +
        '<h2>第一个例子</h2><p>命令是 <code>print("原文")</code>。</p><p>面积为 \\( x^2 \\)。</p>',
    ),
    article(
      102,
      1,
      "小工具的新用途",
      "我们可以用旧电脑做什么？",
      "<p>我们可以用旧电脑做什么？</p><p>这台旧机器又可以使用了。</p>",
    ),
    article(
      201,
      2,
      "서울에서 걷기",
      "오늘은 한강을 따라 산책합니다.",
      "<p>오늘은 한강을 따라 산책합니다.</p><p>강변은 한적합니다.</p>",
    ),
    article(
      301,
      3,
      "A walk in the woods",
      "The path follows a stream.",
      "<p>The path follows a stream.</p>",
    ),
  ];
  data.push(article(103, 1, "Tools and links", "了解更多。", "<p>了解更多。</p>"));
  const en = new Map([
    ["在本地阅读技术文章", "Reading technical articles offline"],
    ["本周我们看看离线阅读和搜索功能。", "This week we explore offline reading and search."],
    ["打开", "Open the"],
    ["阅读指南", "reading guide"],
    ["了解更多。", "to learn more."],
    ["第一个例子", "A first example"],
    ["命令是", "The command is"],
    ["面积为", "The area is"],
    ["这里是全文。", "This paragraph only appears in the full article."],
    ["小工具的新用途", "New uses for small tools"],
    ["我们可以用旧电脑做什么？", "What can we do with an old computer?"],
    ["这台旧机器又可以使用了。", "This old machine is useful again."],
    ["서울에서 걷기", "Walking in Seoul"],
    ["오늘은 한강을 따라 산책합니다.", "Today we walk along the Han River."],
    ["강변은 한적합니다.", "The riverbank is quiet."],
  ]);
  const lookup = new Map(), installed = new Set();
  const key = (r, text) => JSON.stringify([r.source, r.target, text]);
  const pair = (r) => r.source + "/" + r.target;
  const detect = (text) =>
    /[가-힣]/u.test(text) ? "ko" : /[\u3400-\u9fff]/u.test(text) ? "zh-Hans" : "";
  const model = { hold: false, blocked: null, offline: false, holdPack: false, installing: null };
  const listeners = new Set();
  function emit(r, percent, phase = "downloading") {
    const total = supported.find((l) => l.code === r.source).bytes;
    const progress = {
      job: r.job,
      source: r.source,
      total,
      received: Math.round(total * percent / 100),
      phase,
    };
    for (const handler of listeners) handler({ payload: progress });
  }
  const copy = (value) => JSON.parse(JSON.stringify(value));
  async function translate(r) {
    calls.push(copy(r));
    if (scenario === "unavailable") return { error: "Local translation unavailable." };
    switch (r.action) {
      case "languages":
        return { languages: copy(supported) };
      case "status":
        return { status: installed.has(pair(r)) ? "installed" : "supported" };
      case "detect": {
        const sources = r.texts.map(detect);
        return { sources, source: sources[0] };
      }
      case "lookup":
        return { texts: r.texts.map((text) => lookup.get(key(r, text)) ?? null) };
      case "clear":
        lookup.clear();
        return {};
      case "prepare": {
        if (!r.allowDownload || !supported.some((l) => l.code === r.source) || r.target !== "en") {
          throw new Error("Invalid pack request");
        }
        if (model.offline) {
          return { code: "network", error: "Connect to the internet to download the pack." };
        }
        emit(r, 50);
        if (model.holdPack) {
          model.holdPack = false;
          let cancelled = await new Promise((resolve) =>
            model.installing = { job: r.job, resolve }
          );
          model.installing = null;
          if (cancelled) return { code: "cancelled", error: "Download cancelled." };
        }
        emit(r, 100, "installing");
        installed.add(pair(r));
        return { status: "installed" };
      }
      case "remove":
        installed.delete(pair(r));
        return { status: "supported" };
      case "cancel":
        if (model.installing?.job === r.job) model.installing.resolve(true);
        return {};
      case "translate": {
        if (r.allowDownload) throw new Error("Translation cannot trigger a download");
        if (!installed.has(pair(r))) {
          return { code: "download", error: "Download the language pack." };
        }
        if (model.hold === true || (model.hold && r.texts.includes(model.hold))) {
          model.hold = false;
          await new Promise((resolve) => model.blocked = { job: r.job, resolve });
          model.blocked = null;
        }
        const texts = r.texts.map((text) => en.get(text) ?? text);
        r.texts.forEach((text, i) => lookup.set(key(r, text), texts[i]));
        return { texts };
      }
      default:
        throw new Error("Unexpected translation action " + r.action);
    }
  }
  window.__TAURI__ = {
    event: {
      async listen(event, handler) {
        if (event === "translation-download") listeners.add(handler);
        return () => listeners.delete(handler);
      },
    },
    core: {
      async invoke(command, args = {}) {
        const find = (id) => data.find((a) => a.id === id);
        switch (command) {
          case "get_library":
            return copy({
              feeds: feeds.map((f) => ({
                ...f,
                unread_count: data.filter((a) => !a.is_read && a.feed_id === f.id).length,
              })),
              folders: [],
              article_count: data.length,
              unread_count: data.filter((a) => !a.is_read).length,
              saved_count: 0,
            });
          case "get_settings":
            return copy(settings);
          case "set_setting":
            settings[args.key] = args.value;
            return;
          case "get_articles":
            return copy(
              data.filter((a) => !args.query.feed_id || args.query.feed_id === a.feed_id),
            );
          case "get_article":
          case "cache_article":
            return copy(find(args.id));
          case "extract_article": {
            const a = find(args.id);
            a.has_full_content = true;
            a.full_content = a.content + "<p>这里是全文。</p>";
            return copy(a);
          }
          case "update_feed":
            feeds.find((f) => f.id === args.id).title = args.title;
            return;
          case "set_article_state":
            for (const id of args.ids) {
              if (args.isRead != null) find(id).is_read = args.isRead;
              if (args.isSaved != null) find(id).is_saved = args.isSaved;
            }
            return;
          case "set_progress":
            find(args.id).reading_progress = args.progress;
            return;
          case "local_translation":
            return await translate(args.request);
          default:
            errors.push("Unexpected invoke " + command);
            throw new Error(errors.at(-1));
        }
      },
    },
  };
  window.addEventListener("error", (event) => errors.push(event.message));
  window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));
  const $ = (selector) => document.querySelector(selector);
  const frame = () => $(".article-frame")?.contentDocument;
  const title = () => frame()?.querySelector("h1")?.textContent ?? "";
  const articleText = () => frame()?.querySelector("article")?.textContent ?? "";
  const row = (id) => '[data-article-id="' + id + '"]';
  const open = (id) => click(row(id) + ' [data-action="select-article"]');
  const action = (id) => '[data-action="' + id + '"]';
  const strip = (id) => '#translation-strip [data-translate="' + id + '"]';
  const visible = (selector) => !!$(selector)?.getClientRects().length;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const paint = () =>
    Promise.race([
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      delay(250),
    ]);
  async function snapshot(name) {
    await paint();
    snapshots.push(await bridge.postMessage({ snapshot: name }));
    if (["offer", "translated", "download", "progress", "retry"].includes(name)) {
      const bar = $("#translation-strip");
      const rect = bar.getBoundingClientRect();
      const buttons = Array.from(bar.querySelectorAll("button"));
      assert(
        name + " controls fit the reading pane",
        rect.left >= 0 && rect.right <= innerWidth + 1 &&
          bar.scrollWidth <= bar.clientWidth + 1 && buttons.every((button) => {
            const bounds = button.getBoundingClientRect();
            return bounds.width > 0 && bounds.left >= rect.left - 1 &&
              bounds.right <= rect.right + 1 &&
              bounds.top >= rect.top - 1 && bounds.bottom <= rect.bottom + 1;
          }),
      );
    }
  }
  async function waitFor(name, condition) {
    const deadline = performance.now() + 4000;
    while (!condition()) {
      if (performance.now() > deadline || errors.length) throw new Error(name);
      await delay(25);
    }
  }
  async function expect(name, condition) {
    await waitFor(name, condition);
    checks.push(name);
  }
  function assert(name, condition) {
    if (!condition) throw new Error(name);
    checks.push(name);
  }
  async function click(selector) {
    await waitFor(
      "Missing enabled control " + selector,
      () => visible(selector) && !$(selector).disabled,
    );
    $(selector).click();
    await paint();
  }
  async function choose(selector, value) {
    await waitFor("Missing picker " + selector, () => visible(selector) && !$(selector).disabled);
    $(selector).value = value;
    $(selector).dispatchEvent(new Event("change", { bubbles: true }));
    await paint();
  }
  const download = (source) => `[data-pack="${source}"] button`;
  const downloads = () => calls.filter((r) => r.action === "prepare");
  const keyT = () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
  const translations = () => calls.filter((r) => r.action === "translate");
  const wasCancelled = (job) => calls.some((r) => r.action === "cancel" && r.job === job);
  async function run() {
    await open(101);
    await expect(
      "Chinese article opens in the real reader",
      () => title() === data[0].title && articleText().includes(data[0].summary),
    );
    if (scenario === "smoke") {
      await snapshot("original");
      return;
    }
    if (scenario === "unavailable") {
      await delay(250);
      assert(
        "A failure to load the model catalog keeps the article readable",
        title() === data[0].title && !visible(strip("once")),
      );
      if (visible(action("translation")) && !$(action("translation")).disabled) {
        await click(action("translation"));
        await expect(
          "Unsupported translation is explained",
          () => /Local translation unavailable/.test(document.body.innerText),
        );
      }
      assert("Unavailable engine never tries to translate", translations().length === 0);
      await snapshot("unavailable");
      return;
    }
    await expect(
      "First use offers an optional Chinese download with its size",
      () =>
        visible(strip("install")) && visible(strip("always")) &&
        /Chinese.*74.5 MB/.test($("#translation-strip").textContent),
    );
    assert("Opening a feed does not start a model download", !calls.some((r) => r.allowDownload));
    await snapshot("offer");
    await click(strip("always"));
    await expect(
      "First automatic choice also needs explicit download consent",
      () =>
        $("#translate-rule")?.value === "always" &&
        $("#translate-submit")?.textContent.includes("Download") &&
        /74\.5 MB/.test($("#pair-note").textContent),
    );
    await click('#modal [data-action="close-modal"]');
    keyT();
    await expect(
      "T requests a missing model without downloading",
      () => visible(strip("install")) && !visible(strip("always")) && downloads().length === 0,
    );
    assert(
      "Closing an unconfirmed automatic offer preserves feed preferences",
      !settings["translation.feed.1"],
    );
    model.holdPack = true;
    await click(strip("install"));
    await expect(
      "Native pack progress appears in the reader",
      () => model.installing && $("#translation-strip progress")?.value === 50,
    );
    const firstDownload = model.installing;
    emit({ source: "zh-Hans", job: "stale" }, 80);
    assert(
      "Unrelated download progress is ignored",
      $("#translation-strip progress")?.value === 50,
    );
    await snapshot("progress");
    await click(strip("cancel"));
    await expect(
      "Download cancellation keeps original content and removes progress listeners",
      () =>
        wasCancelled(firstDownload.job) && !model.installing && !listeners.size &&
        !installed.size && title() === data[0].title,
    );
    await open(101);
    model.offline = true;
    await click(strip("install"));
    await expect(
      "An offline download failure is retryable",
      () =>
        visible(strip("install")) && /Retry download/.test($(strip("install")).textContent) &&
        /internet/.test($("#translation-strip").textContent),
    );
    await snapshot("retry");
    model.offline = false;
    await click(strip("install"));
    await expect(
      "One click downloads the missing pack and translates the full article",
      () =>
        title() === en.get(data[0].title) && articleText().includes(en.get(data[0].summary)) &&
        visible(strip("bilingual")),
    );
    assert(
      "Only prepare consents to downloads, and translation always targets English",
      downloads().every((r) => r.source === "zh-Hans" && r.target === "en" && r.allowDownload) &&
        translations().every((r) =>
          r.source === "zh-Hans" && r.target === "en" && !r.allowDownload
        ) && !listeners.size,
    );
    assert(
      "Reader paints the first four strings before continuing in small batches",
      translations().find((r) => r.texts?.length)?.texts.length === 4 &&
        translations().every((r) => r.texts.length <= 8),
    );
    assert(
      "Code, equations and link destinations survive translation",
      frame().querySelector("code")?.textContent === 'print("原文")' &&
        !!frame().querySelector("math") &&
        frame().querySelector("article a")?.href === "https://example.invalid/manual",
    );
    assert(
      "Model receives prose without HTML, commands or TeX",
      translations().every((r) => r.texts.every((t) => !/<p>|https:\/\/|print\(|\\\(/.test(t))),
    );
    await snapshot("translated");
    await click(strip("bilingual"));
    await expect(
      "Bilingual mode pairs the original with its translation",
      () =>
        articleText().includes(data[0].summary) && articleText().includes(en.get(data[0].summary)),
    );
    await snapshot("bilingual");
    await click(strip("original"));
    await expect(
      "Original mode restores the unmodified source",
      () => title() === data[0].title && !articleText().includes(en.get(data[0].summary)),
    );
    await click(strip("translated"));
    await expect("Translated mode returns immediately", () => title() === en.get(data[0].title));
    await click(action("extract"));
    await expect(
      "Full-article extraction keeps translation enabled",
      () => articleText().includes(en.get("这里是全文。")),
    );
    await click(action("extract"));
    await expect(
      "Switching back restores only the translated feed text",
      () => title() === en.get(data[0].title) && !articleText().includes(en.get("这里是全文。")),
    );
    await click(action("translation"));
    await expect(
      "Translation dialog exposes source and target languages",
      () =>
        visible("#translate-source") && visible("#translate-target") &&
        visible("#translate-submit"),
    );
    await snapshot("dialog");
    const sourceBounds = $("#translate-source").getBoundingClientRect();
    const targetBounds = $("#translate-target").getBoundingClientRect();
    assert(
      "The source and target languages align in the translation dialog",
      Math.abs(sourceBounds.top - targetBounds.top) < 2 &&
        Math.abs(sourceBounds.bottom - targetBounds.bottom) < 2,
    );
    assert(
      "The target stays English even for a restored library",
      $("#translate-target").textContent === "English" && !$("#translate-target").matches("select"),
    );
    await choose("#translate-source", "ko");
    await expect(
      "Manual Korean selection shows the missing pack size",
      () => /118\.9 MB/.test($("#pair-note").textContent),
    );
    await choose("#translate-source", "zh-Hans");
    await expect(
      "An installed pair is ready offline",
      () => !$("#translate-submit").disabled && /offline/i.test($("#pair-note").textContent),
    );
    await click('#modal [data-action="close-modal"]');
    await open(102);
    await expect(
      "Translate once does not change other articles",
      () => title() === data[1].title && visible(strip("always")),
    );
    await click(strip("always"));
    await expect(
      "Always translate persists the rule for this feed only",
      () => settings["translation.feed.1"] === "always" && !settings["translation.feed.2"],
    );
    await expect(
      "Second article is translated",
      () => articleText().includes(en.get(data[1].summary)),
    );
    await expect(
      "Automatic feeds also translate titles and summaries in the list",
      () =>
        [101, 102].every((id, i) =>
          $(row(id) + " h2")?.textContent === en.get(data[i].title) &&
          $(row(id) + " .article-excerpt")?.textContent === en.get(data[i].summary)
        ),
    );
    assert(
      "Other feeds keep their original previews",
      $(row(201) + " h2")?.textContent === data[2].title,
    );
    assert(
      "List prefetch leaves English titles in bilingual feeds untouched",
      translations().every((r) => !r.texts.includes(data[4].title)),
    );
    await click(action("settings"));
    await expect(
      "Settings shows both independent offline packs",
      () =>
        visible(download("zh-Hans")) && $(download("zh-Hans")).textContent === "Remove" &&
        $(download("ko")).textContent === "Download",
    );
    $(".language-packs").scrollIntoView({ block: "center" });
    await snapshot("settings");
    const beforeRemove = lookup.size;
    await click(download("zh-Hans"));
    await expect(
      "Removing a pack keeps cached translations",
      () =>
        $(download("zh-Hans")).textContent === "Download" && !installed.size &&
        lookup.size >= beforeRemove,
    );
    await click('#modal [data-action="close-modal"]');
    const count = translations().length;
    await open(101);
    await expect(
      "A cached article translates even if the language pack was removed",
      () => title() === en.get(data[0].title),
    );
    assert("A cache hit requires no fresh translation", translations().length === count);
    await snapshot("feed");
    await click(action("settings"));
    await click("#clear-translations");
    await expect(
      "Clear cache removes saved translations and shows the original",
      () => calls.some((r) => r.action === "clear") && title() === data[0].title && !lookup.size,
    );
    await click('#modal [data-action="close-modal"]');
    const before = calls.length;
    await open(102);
    await expect(
      "Automatic translation asks before downloading a missing language",
      () => visible(strip("install")) && /download/i.test($(strip("install")).textContent),
    );
    assert(
      "Automatic jobs cannot authorize language downloads",
      calls.slice(before).every((r) => !r.allowDownload),
    );
    await snapshot("download");
    await click(action("settings"));
    await expect(
      "Pack missing in Settings",
      () => $(download("zh-Hans"))?.textContent === "Download",
    );
    model.holdPack = true;
    await click(download("zh-Hans"));
    await expect(
      "Settings shows the current download and cancel button",
      () =>
        model.installing && $(download("zh-Hans")).textContent === "Cancel" &&
        $(".language-pack progress")?.value === 50,
    );
    $(".language-packs").scrollIntoView({ block: "center" });
    await snapshot("settings-progress");
    await click('#modal [data-action="close-modal"]');
    await click(action("settings"));
    await expect(
      "Reopening Settings can still cancel the download",
      () => model.installing && $(download("zh-Hans"))?.textContent === "Cancel",
    );
    await click(download("zh-Hans"));
    await expect(
      "Cancelling from Settings stops the pending download",
      () =>
        !model.installing && !listeners.size && $(download("zh-Hans")).textContent === "Download",
    );
    await click(download("zh-Hans"));
    await expect(
      "Completing a download in Settings resumes the automatic article",
      () => $(download("zh-Hans")).textContent === "Remove" && title() === en.get(data[1].title),
    );
    assert(
      "Korean remains optional",
      $(download("ko")).textContent === "Download" && !installed.has("ko/en"),
    );
    await click('#modal [data-action="close-modal"]');
    // More than one IPC batch. Keep the last one pending as the user cancels.
    const tail = "마지막 문장입니다.";
    en.set(tail, "This is the last sentence.");
    for (let n = 1; n <= 35; n++) {
      const sentence = "산책길에서 만난 작은 공원 " + n;
      data[2].content += "<p>" + sentence + "</p>";
      en.set(sentence, "A small park on the walking trail " + n);
    }
    data[2].content += "<p>" + tail + "</p>";
    await open(201);
    await expect(
      "Korean feed prompts separately",
      () => title() === data[2].title && visible(strip("install")),
    );
    model.hold = tail;
    await click(strip("install"));
    await expect(
      "An active request is cancellable",
      () => model.blocked && visible(strip("cancel")),
    );
    const first = model.blocked;
    await expect(
      "The first batch is readable while the last one is pending",
      () => title() === en.get(data[2].title) && articleText().includes(tail),
    );
    await click(strip("cancel"));
    await expect("Cancel reaches the native job", () => wasCancelled(first.job));
    first.resolve();
    await waitFor("First translation completed", () => !model.blocked);
    await paint();
    assert(
      "Late response after cancellation is ignored",
      title() === data[2].title && !articleText().includes(en.get(data[2].summary)),
    );
    lookup.delete(key({ source: "ko", target: "en" }, tail));
    keyT();
    await expect(
      "T resumes after partial cancellation and translates the final paragraph",
      () => title() === en.get(data[2].title) && articleText().includes(en.get(tail)),
    );
    lookup.clear();
    await open(201);
    await waitFor(
      "Reopening the cancelled article offers translation again",
      () => visible(strip("once")),
    );
    model.hold = true;
    await click(strip("once"));
    await waitFor("Second request started", () => !!model.blocked);
    const second = model.blocked;
    await open(301);
    await expect(
      "Changing articles cancels a pending request",
      () => wasCancelled(second.job) && title() === data[3].title,
    );
    second.resolve();
    await waitFor("Second translation completed", () => !model.blocked);
    await delay(180);
    assert(
      "Late Korean results never replace the English article",
      title() === data[3].title && !visible(strip("once")) && !visible(strip("install")),
    );
    await open(201);
    await expect("Reopening Korean content remains opt-in", () => visible(strip("once")));
    await click(strip("once"));
    await expect(
      "Korean prose is translated",
      () => title() === en.get(data[2].title) && articleText().includes(en.get(data[2].summary)),
    );
    await snapshot("korean");
    await click('[data-action="edit-feed"][data-id="1"]');
    await expect(
      "Feed settings remember the automatic rule",
      () => $("#feed-translation")?.value === "always",
    );
    await choose("#feed-translation", "never");
    await click('#feed-form [type="submit"]');
    await expect(
      "Turning translation off restores the original list titles",
      () =>
        settings["translation.feed.1"] === "never" &&
        $(row(101) + " h2")?.textContent === data[0].title,
    );
    await open(101);
    await expect("Manual-only feeds open their original article", () => title() === data[0].title);
    await delay(200);
    assert(
      "Manual-only feeds suppress the translation prompt",
      !visible(strip("once")) && !visible(strip("install")),
    );
    assert("No leaked download event handlers", !listeners.size);
    assert(
      "All native downloads came from explicit prepare actions",
      calls.filter((r) => r.allowDownload).every((r) => r.action === "prepare"),
    );
  }
  window.addEventListener("DOMContentLoaded", async () => {
    let failure = "";
    try {
      await run();
      if (errors.length) throw new Error("Unexpected JavaScript errors");
    } catch (error) {
      failure = String(error);
      await snapshot("failure").catch(() => {});
    }
    const info = failure
      ? {
        title: title(),
        iframe: $(".article-frame")?.srcdoc.slice(-950),
        rendered: frame()?.documentElement?.outerHTML?.slice(-950),
        url: frame()?.URL,
        height: $(".article-frame")?.clientHeight,
        strip: $("#translation-strip")?.outerHTML,
        modal: $("#modal[open]")?.innerText,
        toast: $("#toast-region")?.innerText,
        calls: calls.slice(-5),
        errors,
      }
      : {};
    await bridge.postMessage({
      type: "report",
      ok: !failure,
      scenario,
      checks,
      snapshots,
      failure,
      ...info,
    });
  });
})();
