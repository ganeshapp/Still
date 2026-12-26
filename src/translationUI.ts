import { errorText, escapeHTML as esc, invoke } from "./bridge.ts";
import { icon } from "./icons.ts";
import { articleTexts, type ReadingMode, type TranslationView } from "./reader.ts";
import {
  feedKey,
  type FeedRule,
  feedRule,
  LanguagePack,
  localTranslation,
  policy,
  sourceText,
  target,
  TranslatedList,
  TranslationFailure,
  TranslationJob,
} from "./translation.ts";
import type { Article, ArticleSummary, Settings } from "./types.ts";

type Hooks = {
  settings: () => Settings;
  article: () => Article | null;
  full: () => boolean;
  render: (view?: TranslationView) => void;
  renderList: () => void;
  modal: (title: string, body: string) => void;
  close: () => void;
  notify: (message: string, kind?: string) => void;
};
type Phase = "hidden" | "offer" | "working" | "done" | "error" | "download";
const select = (id: string) => document.getElementById(id) as HTMLSelectElement;
const modes = [["original", "Original"], ["translated", "Translated"], [
  "bilingual",
  "Bilingual",
]] as const;
const options = (choices: readonly (readonly [string, string])[], value: string) =>
  choices.map(([key, label]) =>
    `<option value="${esc(key)}" ${key === value ? "selected" : ""}>${esc(label)}</option>`
  ).join("");
const behaviorChoices = [["ask", "Offer to translate"], ["always", "Translate automatically"], [
  "never",
  "Only when I ask",
]] as const;

function sourceSample(a: Article, full: boolean) {
  const raw = (full && a.full_content) || a.content;
  // Use prose from the active version, not a publisher's language declaration or its code samples.
  const excerpt = raw.slice(0, 24000).replace(/<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*(?:>|$)/g, " ").replace(/&[#a-z0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
  return [a.title, excerpt || a.summary].join("\n").slice(0, 2500);
}

function sizeText(bytes: number) {
  return (bytes / 1_000_000).toFixed(1) + " MB";
}
function progressText(pack: LanguagePack) {
  const progress = pack.progress!;
  if (progress.phase === "installing") return "Installing…";
  if (!progress.received) return "Starting download…";
  return `${sizeText(progress.received)} of ${sizeText(progress.total)}`;
}
function progressBar(pack: LanguagePack) {
  const p = pack.progress!;
  const percent = p.total > 0 ? Math.min(100, Math.floor(p.received * 100 / p.total)) : 0;
  return `<progress class="translation-progress" max="100" ${
    percent && p.phase !== "installing" ? 'value="' + percent + '"' : ""
  } aria-label="Downloading ${esc(pack.language.name)}"></progress>`;
}

export class TranslationUI {
  private hooks: Hooks;
  private strip: HTMLElement;
  private packs = new Map<string, LanguagePack>();
  private ready: Promise<void>;
  private failure = "";
  private source = "";
  private mode: ReadingMode = "original";
  private phase: Phase = "hidden";
  private error = "";
  private values = new Map<string, string>();
  private total = 0;
  private sequence = 0;
  private job?: TranslationJob;
  private readonly list = new TranslatedList((id, value) => {
    const row = document.querySelector(`[data-article-id="${id}"]`);
    const title = row?.querySelector("h2"), excerpt = row?.querySelector(".article-excerpt");
    if (title && value.title) title.textContent = value.title;
    if (excerpt && value.summary) excerpt.textContent = value.summary;
  });
  constructor(strip: HTMLElement, hooks: Hooks) {
    this.strip = strip;
    this.hooks = hooks;
    this.ready = localTranslation("languages").then((reply) => {
      for (const language of reply.languages ?? []) {
        const pack = new LanguagePack(language, (pack) => this.syncPack(pack));
        this.packs.set(language.code, pack);
      }
      if (!this.packs.size) this.failure = "Offline translation is unavailable.";
    }).catch((error) => {
      this.failure = errorText(error);
    });
    strip.addEventListener("click", (event) => {
      const action = (event.target as Element).closest<HTMLElement>("[data-translate]")?.dataset
        .translate;
      if (action) void this.handle(action).catch((e) => this.hooks.notify(errorText(e), "error"));
    });
  }
  private get pack() {
    return this.packs.get(this.source);
  }
  private get preferredMode() {
    return this.hooks.settings()["translation.mode"] === "bilingual" ? "bilingual" : "translated";
  }
  private async save(key: string, value: string) {
    const settings = this.hooks.settings();
    await invoke("set_setting", { key, value });
    settings[key] = value;
  }
  get view(): TranslationView | undefined {
    return this.values.size ? { mode: this.mode, values: this.values, target } : undefined;
  }
  row(a: ArticleSummary) {
    return this.list.row(a.id);
  }
  previews(rows: ArticleSummary[]) {
    this.list.schedule(rows, this.hooks.settings());
  }
  resetList() {
    this.list.reset();
    if (this.job) this.list.pause();
  }
  private refreshList() {
    this.resetList();
    this.hooks.renderList();
  }
  private cancel() {
    this.sequence++;
    this.job?.cancel();
    this.job = undefined;
    this.list.resume();
  }
  clear() {
    this.cancel();
    this.values = new Map();
    this.source = "";
    this.mode = "original";
    this.phase = "hidden";
    this.paint();
  }
  async opened(sameArticle = false) {
    const article = this.hooks.article();
    const previous = sameArticle && (this.values.size || this.phase === "working")
      ? this.mode
      : undefined;
    const previousSource = this.source;
    this.clear();
    if (!article) return;
    const seq = this.sequence;
    await this.ready;
    if (seq !== this.sequence || this.failure) return;
    const rule = policy(this.hooks.settings(), article.feed_id);
    if (rule === "never" && !sameArticle) return;
    try {
      const data = await localTranslation("detect", {
        texts: [sourceSample(article, this.hooks.full())],
      });
      if (seq !== this.sequence) return;
      this.source = previous ? previousSource : data.source || "";
      const pack = this.pack;
      if (!pack || previous === "original" || (!previous && rule === "never")) return;
      if (previous || rule === "always") {
        await this.start(false, previous || this.preferredMode);
        return;
      }
      if (pack.installed === null) await pack.check();
      if (seq !== this.sequence) return;
      this.phase = "offer";
      this.paint();
    } catch { /* Language detection is optional. Manual translation remains available. */ }
  }
  private paint() {
    const strip = this.strip;
    strip.classList.toggle("hidden", this.phase === "hidden");
    const tool = document.querySelector('[data-action="translation"]');
    tool?.classList.toggle("is-translating", this.phase !== "hidden" && this.phase !== "offer");
    if (this.phase === "hidden") {
      strip.replaceChildren();
      return;
    }
    const action = (id: string, label: string, cls = "") =>
      `<button data-translate="${id}" class="${cls}">${esc(label)}</button>`;
    const pack = this.pack;
    if (!pack) return;
    const label = esc(pack.language.name);
    const size = sizeText(pack.language.bytes);
    const dismiss =
      `<button class="strip-dismiss" data-translate="dismiss" title="Dismiss" aria-label="Dismiss translation bar">${
        icon("close")
      }</button>`;
    const prompt = (text: string) => `<span class="translation-language">${text}</span>`;
    let body = "";
    if (
      pack.progress &&
      (this.phase === "working" || this.phase === "download" || this.phase === "offer")
    ) {
      const info = `<span>${label} · ${progressText(pack)}</span>${progressBar(pack)}`;
      const indicator = strip.querySelector(".pack-progress");
      if (indicator) {
        indicator.innerHTML = info;
        return;
      }
      body = `<div class="pack-progress" role="status">${info}</div>${action("cancel", "Cancel")}`;
    } else if (this.phase === "offer" || this.phase === "download") {
      const available = pack.installed === true;
      const primary = available
        ? action("once", "Translate to English", "strip-primary")
        : action("install", "Download & translate", "strip-primary");
      const description = available
        ? label
        : `${label} → English <span class="translation-size">${size}</span>`;
      const feed = this.phase === "offer"
        ? action("always", "Always translate this feed")
        : action("options", "Options");
      body = `${prompt(description)}${primary}${feed}${dismiss}`;
    } else if (this.phase === "working") {
      body =
        `<span class="spinner"></span><span class="translation-language" role="status">Translating to English… ${
          this.total ? Math.floor(this.values.size / this.total * 100) + "%" : ""
        }</span>${action("cancel", "Cancel")}`;
    } else if (this.phase === "done") {
      body = `<div class="translation-modes" role="group" aria-label="Reading mode">${
        modes.map(([key, name]) =>
          `<button data-translate="${key}" aria-pressed="${this.mode === key}">${name}</button>`
        ).join("")
      }</div><button class="translation-pair" data-translate="options" title="Translation options">English ${
        icon("down")
      }</button>${dismiss}`;
    } else {
      const retry = pack.installed === false
        ? action("install", "Retry download · " + size, "strip-primary")
        : action("once", "Retry", "strip-primary");
      body = `<span class="translation-language" role="status">${esc(this.error)}</span>${retry}${
        action("options", "Options")
      }${dismiss}`;
    }
    const focus = strip.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.translate
      : null;
    strip.innerHTML = body;
    if (focus) {
      strip.querySelector<HTMLElement>(`[data-translate="${focus}"]`)?.focus({
        preventScroll: true,
      });
    }
  }
  private async handle(action: string) {
    const article = this.hooks.article();
    if (!article) return;
    if (action === "options") {
      await this.dialog();
      return;
    }
    if (action === "dismiss" || action === "cancel") {
      if (action === "cancel") this.pack?.cancel();
      this.cancel();
      const reset = this.phase !== "done" && this.values.size > 0;
      this.phase = "hidden";
      if (action === "cancel" || reset) {
        this.values.clear();
        this.mode = "original";
        this.hooks.render();
      }
      this.paint();
      return;
    }
    if (action === "always" && !this.pack?.installed) {
      await this.dialog("always");
      return;
    }
    if (action === "always") {
      const seq = this.sequence;
      await this.save(feedKey(article.feed_id), "always");
      if (seq !== this.sequence) return;
      this.refreshList();
    }
    if (action === "once" || action === "always" || action === "install") {
      await this.start(
        action === "install",
        this.mode === "original" ? this.preferredMode : this.mode,
      );
    } else if (action === "translated" || action === "bilingual" || action === "original") {
      this.mode = action;
      this.paint();
      this.hooks.render(this.view);
    }
  }
  async toggle() {
    if (this.phase === "working") {
      await this.handle("cancel");
      return;
    }
    if (this.values.size && this.values.size === this.total) {
      this.phase = "done";
      await this.handle(this.mode === "original" ? this.preferredMode : "original");
    } else if (this.pack) {
      await this.start(false, this.preferredMode);
    } else await this.dialog();
  }

  private async start(allowDownload: boolean, mode: ReadingMode) {
    const article = this.hooks.article();
    const pack = this.pack;
    if (!article || !pack) return;
    this.cancel();
    const job = this.job = new TranslationJob();
    this.list.pause();
    this.mode = mode;
    this.phase = "working";
    this.values = new Map();
    this.total = 0;
    this.paint();
    this.hooks.render();
    const source = this.source;
    let succeeded = false;
    try {
      const texts = articleTexts(article, this.hooks.full()).filter((t) => sourceText(t, source));
      this.total = texts.length;
      if (!texts.length) throw new TranslationFailure("No text found in this language.");
      await job.translate(
        texts.map((text) => ({ id: article.id, text })),
        source,
        allowDownload ? () => pack.install(job) : undefined,
        (item, value) => {
          this.values.set(item.text, value);
        },
        () => {
          this.hooks.render(this.view);
          this.paint();
        },
      );
      job.check();
      this.phase = "done";
      succeeded = true;
    } catch (error) {
      if (this.job !== job) return;
      const code = error instanceof TranslationFailure ? error.code : "failed";
      if (job.cancelled || code === "cancelled") {
        this.values.clear();
        this.phase = "offer";
        this.mode = "original";
        this.hooks.render();
      } else if (code === "download") {
        pack.installed = false;
        this.phase = "download";
      } else {
        this.phase = "error";
        this.error = errorText(error);
      }
    } finally {
      if (this.job === job) {
        this.job = undefined;
        this.paint();
        this.list.resume();
        if (
          succeeded && allowDownload && policy(this.hooks.settings(), article.feed_id) === "always"
        ) this.refreshList();
      }
    }
  }

  async dialog(suggestedRule?: FeedRule) {
    const article = this.hooks.article();
    if (!article) return;
    await this.ready;
    if (this.hooks.article()?.id !== article.id) return;
    if (this.failure) {
      this.hooks.modal("Translation", `<p class="modal-description">${esc(this.failure)}</p>`);
      return;
    }
    let source = this.source;
    if (!source) {
      const detected = await localTranslation("detect", {
        texts: [sourceSample(article, this.hooks.full())],
      });
      source = detected.source ?? "";
      if (this.hooks.article()?.id !== article.id) return;
    }
    const from = this.packs.has(source) ? source : "";
    const choices = [...this.packs.values()].map(({ language }) =>
      [language.code, language.name] as const
    );
    this.hooks.modal(
      "Translate article",
      `<form id="translate-form">
      <div class="translation-selectors"><label>From<select id="translate-source" required>
      ${from ? "" : '<option value="">Choose language</option>'}${
        options(choices, from)
      }</select></label>
      ${icon("arrow")}<label>To<span id="translate-target">English</span></label></div>
      <p id="pair-note" class="pair-note" role="status"></p>
      <label class="field-label" for="translate-mode">Reading mode</label>
      <select id="translate-mode">${
        options(modes.slice(1), this.mode === "original" ? this.preferredMode : this.mode)
      }</select>
      <label class="field-label" for="translate-rule">When opening this feed</label>
      <select id="translate-rule">${this.ruleOptions(article.feed_id)}</select>
      <p class="translation-privacy">Still translates on this Mac. Article text stays on your device, and you can switch back to the original at any time.</p>
      <p id="form-error" role="alert" class="form-error hidden"></p>
      <div class="modal-actions">${
        this.view
          ? '<button type="button" class="text-button" id="translate-original">Show original</button>'
          : ""
      }<span class="spacer"></span><button class="secondary-button" type="button" data-action="close-modal">Cancel</button><button id="translate-submit" type="submit" class="primary-button" disabled>Translate</button></div>
      </form>`,
    );
    const form = document.querySelector<HTMLFormElement>("#translate-form")!;
    const submit = document.querySelector<HTMLButtonElement>("#translate-submit")!;
    const note = document.getElementById("pair-note")!;
    const rule = select("translate-rule");
    if (suggestedRule) rule.value = suggestedRule;
    const picker = select("translate-source");
    const check = async () => {
      submit.disabled = true;
      const pack = this.packs.get(picker.value);
      if (!pack) {
        note.textContent = "Choose Chinese or Korean to translate into English.";
        return;
      }
      note.textContent = "Checking language pack…";
      await pack.check();
      if (!form.isConnected || picker.value !== pack.language.code) return;
      this.paintDialog(pack);
    };
    picker.addEventListener("change", () => void check());
    void check();
    document.querySelector("#translate-original")?.addEventListener("click", () => {
      this.cancel();
      this.phase = this.values.size === this.total ? "done" : "offer";
      this.hooks.close();
      void this.handle("original");
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      const source = picker.value;
      const allowDownload = submit.dataset.download === source;
      const mode = select("translate-mode").value as ReadingMode;
      try {
        const changed = rule.value !== feedRule(this.hooks.settings(), article.feed_id);
        if (changed) await this.save(feedKey(article.feed_id), rule.value);
        if (!form.isConnected || this.hooks.article()?.id !== article.id) return;
        this.source = source;
        this.hooks.close();
        if (changed) this.refreshList();
        await this.start(allowDownload, mode);
      } catch (e) {
        submit.disabled = false;
        const error = form.querySelector<HTMLElement>("#form-error")!;
        error.textContent = errorText(e);
        error.classList.remove("hidden");
      }
    });
  }
  private ruleOptions(id: number) {
    return options(
      [["default", "Use reading preferences"], ...behaviorChoices],
      feedRule(this.hooks.settings(), id),
    );
  }
  feedField(id: number) {
    return `<label class="field-label" for="feed-translation">Translation</label><select id="feed-translation">${
      this.ruleOptions(id)
    }</select>`;
  }
  async saveFeed(id: number, rule: FeedRule) {
    if (feedRule(this.hooks.settings(), id) === rule) return;
    await this.save(feedKey(id), rule);
    this.refreshList();
    if (this.hooks.article()?.feed_id === id) {
      this.hooks.render();
      void this.opened();
    }
  }
  private paintDialog(pack: LanguagePack) {
    const submit = document.querySelector<HTMLButtonElement>("#modal[open] #translate-submit");
    if (!submit || select("translate-source").value !== pack.language.code) return;
    const note = document.getElementById("pair-note")!;
    submit.disabled = !!pack.progress || pack.removing || pack.installed === null;
    submit.dataset.download = pack.installed === false ? pack.language.code : "";
    submit.textContent = pack.installed === false ? "Download & translate" : "Translate";
    note.textContent = pack.progress
      ? progressText(pack)
      : pack.removing
      ? "Removing pack…"
      : pack.installed
      ? "Ready to use offline."
      : pack.installed === false
      ? `Download the ${pack.language.name} pack once (${
        sizeText(pack.language.bytes)
      }) to read offline.`
      : pack.error || "Checking language pack…";
  }

  private syncPack(pack: LanguagePack) {
    if (this.pack === pack) this.paint();
    this.paintDialog(pack);
    const row = document.querySelector<HTMLElement>(
      `[data-pack="${CSS.escape(pack.language.code)}"]`,
    );
    if (!row) return;
    const button = row.querySelector("button")!;
    const note = row.querySelector<HTMLElement>(".pack-note")!;
    const detail = row.querySelector<HTMLElement>(".pack-detail")!;
    const language = pack.language;
    const size = sizeText(language.bytes);
    const checking = pack.installed === null && !pack.error;
    const caption = pack.removing
      ? "Removing…"
      : pack.progress
      ? "Cancel"
      : checking
      ? "Checking…"
      : pack.error
      ? "Retry"
      : pack.installed
      ? "Remove"
      : "Download";
    button.disabled = checking || pack.removing;
    button.setAttribute("aria-label", caption + " " + language.name + " pack");
    button.textContent = caption;
    note.textContent = pack.progress
      ? progressText(pack)
      : pack.error
      ? pack.error
      : pack.installed
      ? "Available offline"
      : `${size} download`;
    note.classList.toggle("pack-error", !!pack.error);
    detail.innerHTML = pack.progress
      ? progressBar(pack)
      : pack.installed && !pack.error
      ? icon("check")
      : "";
  }

  private async changePack(pack: LanguagePack) {
    if (pack.progress) {
      pack.cancel();
      return;
    }
    if (pack.installed === null) {
      await pack.check();
      return;
    }
    if (pack.installed) {
      if (this.pack === pack && this.job) await this.handle("cancel");
      await pack.remove();
    } else {
      try {
        await pack.install(new TranslationJob());
      } catch {
        // The affected language row shows the error and offers a retry.
        return;
      }
    }
    this.refreshList();
    if (this.pack === pack && pack.installed && this.phase === "download") {
      void this.start(false, this.mode);
    }
  }

  async settingsSection(container: HTMLElement) {
    await this.ready;
    if (!container.isConnected) return;
    if (this.failure) {
      container.innerHTML = `<h3>Translation</h3><p class="subtle">${esc(this.failure)}</p>`;
      return;
    }
    const settings = this.hooks.settings();
    container.innerHTML = `<h3>Translation</h3>
    <p class="pack-intro">Choose a language pack to translate into English offline on this Mac.</p>
    <div class="language-packs">${
      [...this.packs.values()].map(({ language }) => `
      <div class="language-pack" data-pack="${esc(language.code)}">
        <span class="pack-symbol" aria-hidden="true">${language.code === "ko" ? "한" : "中"}</span>
        <div class="pack-info">
          <strong>${esc(language.name)} <span aria-hidden="true">→</span> English</strong>
          <small class="pack-note" role="status">Checking…</small>
        </div>
        <span class="pack-detail"></span>
        <button class="secondary-button small" type="button" disabled>Checking…</button>
      </div>`).join("")
    }
    </div>
    <div class="setting-row"><label for="translation-behavior">Chinese and Korean articles<small>Individual feed settings take priority</small></label><select id="translation-behavior">${
      options(behaviorChoices, settings["translation.behavior"] || "ask")
    }</select></div>
    <div class="setting-row"><label for="translation-mode">Default translation view</label><select id="translation-mode">${
      options(modes.slice(1), this.preferredMode)
    }</select></div>
    <div class="setting-row"><div>Cached translations<small>Clearing keeps articles and downloaded packs</small></div><button id="clear-translations" class="secondary-button small">Clear cache</button></div>`;
    for (const pack of this.packs.values()) {
      const button = container.querySelector<HTMLButtonElement>(
        `[data-pack="${CSS.escape(pack.language.code)}"] button`,
      )!;
      button.addEventListener("click", () => void this.changePack(pack));
      this.syncPack(pack);
      void pack.check();
    }
    const clear = container.querySelector<HTMLButtonElement>("#clear-translations")!;
    clear.addEventListener("click", async () => {
      clear.disabled = true;
      this.clear();
      this.list.reset();
      this.hooks.render();
      try {
        await localTranslation("clear");
        clear.textContent = "Cleared";
        this.list.pause();
        this.hooks.renderList();
      } catch (e) {
        clear.disabled = false;
        this.hooks.notify(errorText(e), "error");
      }
    });
    for (
      const [id, key] of [[
        "translation-behavior",
        "translation.behavior",
      ], ["translation-mode", "translation.mode"]] as const
    ) {
      const field = select(id);
      field.addEventListener("change", async () => {
        field.disabled = true;
        try {
          await this.save(key, field.value);
          this.refreshList();
          this.hooks.render();
          void this.opened();
        } catch (e) {
          this.hooks.notify(errorText(e), "error");
          field.value = settings[key] || "";
        } finally {
          field.disabled = false;
        }
      });
    }
  }
}
