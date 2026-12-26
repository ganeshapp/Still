import { errorText, invoke } from "./bridge.ts";
import type { ArticleSummary, Settings } from "./types.ts";

export type Language = { code: string; name: string; bytes: number };
export const target = "en";
type DownloadProgress = {
  job: string;
  source: string;
  received: number;
  total: number;
  phase: "downloading" | "installing";
};
export type TextItem = { id: number; text: string };
type Response = {
  status?: "installed" | "supported" | "unsupported";
  languages?: Language[];
  source?: string;
  sources?: string[];
  texts?: (string | null)[];
  error?: string;
  code?: string;
};
export type FeedRule = "default" | "always" | "ask" | "never";
export const feedKey = (id: number) => "translation.feed." + id;
export function feedRule(settings: Settings, id: number): FeedRule {
  const rule = settings[feedKey(id)];
  return rule === "always" || rule === "ask" || rule === "never" ? rule : "default";
}
export function policy(settings: Settings, id: number): Exclude<FeedRule, "default"> {
  const rule = feedRule(settings, id);
  if (rule !== "default") return rule;
  const global = settings["translation.behavior"];
  return global === "always" || global === "never" ? global : "ask";
}
export function sourceText(text: string, source: string) {
  if (source === "zh-Hans") return /\p{Script=Han}/u.test(text);
  if (source === "ko") return /[\p{Script=Hangul}\p{Script=Han}]/u.test(text);
  return false;
}

export class TranslationFailure extends Error {
  code: string;
  constructor(message: string, code = "failed") {
    super(message);
    this.code = code;
  }
}

export async function localTranslation(
  action: string,
  options: Record<string, unknown> = {},
): Promise<Response> {
  const result = await invoke<Response>("local_translation", { request: { action, ...options } });
  if (result.error) throw new TranslationFailure(result.error, result.code);
  return result;
}

// The reader preempts automatic list translation. Queue native operations so
// moving to another article never starts a competing inference on the same model.
let serial = Promise.resolve();
let jobNumber = 0;
export class TranslationJob {
  readonly job = "still-" + (++jobNumber);
  cancelled = false;
  private active = false;

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    if (this.active) void localTranslation("cancel", { job: this.job }).catch(() => {});
  }

  check(): void {
    if (this.cancelled) throw new TranslationFailure("Translation cancelled.", "cancelled");
  }

  private run(action: string, params: Record<string, unknown>): Promise<Response> {
    const result = serial.then(async () => {
      this.check();
      this.active = true;
      try {
        const result = await localTranslation(action, { ...params, job: this.job });
        this.check();
        return result;
      } finally {
        this.active = false;
      }
    });
    serial = result.then(() => {}, () => {});
    return result;
  }

  async prepare(source: string, report: (progress: DownloadProgress) => void): Promise<void> {
    const unlisten = await window.__TAURI__?.event?.listen<DownloadProgress>(
      "translation-download",
      ({ payload }) => {
        if (this.cancelled || payload.job !== this.job || payload.source !== source) return;
        report(payload);
      },
    ).catch(() => undefined);
    try {
      const result = await this.run("prepare", { source, target, allowDownload: true });
      if (result.status !== "installed") {
        throw new TranslationFailure("The download didn’t finish.");
      }
    } finally {
      unlisten?.();
    }
  }

  async remove(source: string): Promise<void> {
    await this.run("remove", { source, target });
  }

  async translate(
    items: TextItem[],
    source: string,
    download: (() => Promise<void>) | undefined,
    output: (item: TextItem, translation: string) => void,
    progress: () => void,
  ): Promise<void> {
    const misses: TextItem[] = [];
    // Look up whole pages first. A cached article can still be read after a
    // language pack has been removed. Never send HTML or an article URL.
    for (let offset = 0; offset < items.length; offset += 128) {
      this.check();
      const page = items.slice(offset, offset + 128);
      const reply = await localTranslation("lookup", { source, target, ...vectors(page) });
      this.check();
      if (reply.texts?.length !== page.length) {
        throw new TranslationFailure("Couldn’t read cached translations.");
      }
      page.forEach((item, i) => {
        const text = reply.texts?.[i];
        if (text) output(item, text);
        else misses.push(item);
      });
    }
    if (misses.length !== items.length) progress();
    if (!misses.length) return;
    if (download) await download();
    for (const batch of batches(misses)) {
      this.check();
      const result = await this.run("translate", {
        source,
        target,
        ...vectors(batch),
        allowDownload: false,
      });
      this.check();
      const texts = result.texts;
      if (!texts || texts.length !== batch.length || texts.some((value) => !value?.trim())) {
        throw new TranslationFailure("Some passages couldn’t be translated.");
      }
      batch.forEach((item, i) => output(item, texts[i]!));
      progress();
    }
  }
}
function vectors(items: TextItem[]) {
  return { articleIds: items.map((item) => item.id), texts: items.map((item) => item.text) };
}
export function* batches(items: TextItem[]): Generator<TextItem[]> {
  let page: TextItem[] = [];
  let length = 0;
  let maxItems = 4;
  for (const item of items) {
    if (page.length >= maxItems || (page.length && length + item.text.length > 3200)) {
      yield page;
      page = [];
      length = 0;
      maxItems = 8;
    }
    length += item.text.length;
    page.push(item);
  }
  if (page.length) yield page;
}

// One state per pack, shared by the reader and Settings. A download started in
// Settings can continue after its dialog closes and be cancelled on reopening.
export class LanguagePack {
  readonly language: Language;
  installed: boolean | null = null;
  error = "";
  progress?: DownloadProgress;
  removing = false;
  private version = 0;
  private job?: TranslationJob;
  private changed: (pack: LanguagePack) => void;
  constructor(language: Language, changed: (pack: LanguagePack) => void) {
    this.language = language;
    this.changed = changed;
  }
  async check() {
    if (this.job) return;
    const seq = ++this.version;
    try {
      const result = await localTranslation("status", { source: this.language.code, target });
      if (seq !== this.version) return;
      this.installed = result.status === "installed";
      this.error = "";
    } catch (error) {
      if (seq !== this.version) return;
      this.error = errorText(error);
      this.installed = null;
    }
    this.changed(this);
  }
  cancel() {
    if (this.progress) this.job?.cancel();
  }
  async install(job: TranslationJob) {
    if (this.job) throw new TranslationFailure("This language pack is already in use.");
    if (this.installed) return;
    const source = this.language.code;
    this.job = job;
    this.version++;
    this.error = "";
    this.progress = {
      job: job.job,
      source,
      received: 0,
      total: this.language.bytes,
      phase: "downloading",
    };
    this.changed(this);
    try {
      await job.prepare(source, (progress) => {
        this.progress = progress;
        this.changed(this);
      });
      this.installed = true;
    } catch (error) {
      if (!job.cancelled) this.error = errorText(error);
      throw error;
    } finally {
      this.progress = undefined;
      this.job = undefined;
      this.changed(this);
      if (job.cancelled) void this.check();
    }
  }
  async remove() {
    if (this.job || !this.installed) return;
    this.version++;
    this.removing = true;
    this.error = "";
    this.job = new TranslationJob();
    this.changed(this);
    try {
      await this.job.remove(this.language.code);
      this.installed = false;
    } catch (error) {
      this.error = errorText(error);
    } finally {
      this.removing = false;
      this.job = undefined;
      this.changed(this);
    }
  }
}

export type RowTranslation = { title?: string; summary?: string };
export class TranslatedList {
  private readonly values = new Map<number, RowTranslation>();
  private visited = new Set<number>();
  private timer = 0;
  private current: TranslationJob | null = null;
  private next: ArticleSummary[] = [];
  private paused = false;
  private settings: Settings = {};
  private update: (id: number, value: RowTranslation) => void;
  constructor(update: (id: number, value: RowTranslation) => void) {
    this.update = update;
  }
  row(id: number) {
    return this.values.get(id);
  }
  reset() {
    this.pause();
    this.values.clear();
    this.visited.clear();
    this.next = [];
    this.paused = false;
  }
  pause() {
    this.paused = true;
    window.clearTimeout(this.timer);
    this.current?.cancel();
    this.current = null;
  }
  resume() {
    this.paused = false;
    this.queue();
  }
  schedule(rows: ArticleSummary[], settings: Settings) {
    this.next = rows;
    this.settings = settings;
    this.queue();
  }
  private queue() {
    window.clearTimeout(this.timer);
    if (!this.paused && !this.current && this.next.length) {
      this.timer = window.setTimeout(() => void this.prefetch(), 180);
    }
  }
  private async prefetch() {
    const job = this.current = new TranslationJob();
    const rows = this.next.filter((row) =>
      !this.visited.has(row.id) && policy(this.settings, row.feed_id) === "always"
    ).slice(0, 24);
    if (!rows.length) {
      this.current = null;
      return;
    }
    try {
      const result = await localTranslation("detect", {
        texts: rows.map((a) => (a.title + "\n" + a.summary).slice(0, 1200)),
      });
      job.check();
      const groups = new Map<string, TextItem[]>();
      rows.forEach((row, i) => {
        const source = result.sources?.[i];
        if (!source) return;
        const items = groups.get(source) ?? [];
        for (const text of [row.title, row.summary]) {
          if (text.length <= 1600 && sourceText(text, source)) items.push({ id: row.id, text });
        }
        if (items.length) groups.set(source, items);
      });
      for (const [source, items] of groups) {
        job.check();
        const changed = new Set<number>();
        try {
          await job.translate(items, source, undefined, (item, value) => {
            const row = rows.find((a) => a.id === item.id)!;
            const copy = this.values.get(item.id) ?? {};
            if (row.title === item.text) copy.title = value;
            if (row.summary === item.text) copy.summary = value;
            this.values.set(item.id, copy);
            changed.add(item.id);
          }, () => {
            for (const id of changed) this.update(id, this.values.get(id)!);
            changed.clear();
          });
        } catch { /* The reader offers first-use downloads. List prefetch never prompts. */ }
      }
    } catch {
      /* A failed preview must leave the original list usable. */
    } finally {
      if (this.current === job) {
        for (const row of rows) this.visited.add(row.id);
        this.current = null;
        this.queue();
      }
    }
  }
}
