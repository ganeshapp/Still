import { escapeHTML } from "./bridge.ts";
import { paintPalette, paletteId } from "./palettes.ts";
import type { Article, Settings } from "./types.ts";
import { mathStyles, renderMathInElement } from "./math.ts";
import {
  ArticleTranslation,
  translationStyles,
  type TranslationView,
} from "./articleTranslation.ts";
export type { ReadingMode, TranslationView } from "./articleTranslation.ts";

function webAddress(href: string): URL | undefined {
  if (!/^https?:\/\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { /* Malformed feed URL. */ }
}

// Compare actual destinations, not anchor labels. A feed's "Read on website"
// link often matches the article exactly, with no fragment to scroll to.
function followLink(
  doc: Document,
  articleURL: string,
  href: string,
  external: boolean,
  open: (url: string) => void,
): void {
  const article = webAddress(articleURL);
  const local = href.startsWith("#");
  const url = local ? (article && new URL(href, article)) : webAddress(href);
  const fragment = local ? href.slice(1) : url?.hash.slice(1);
  const samePage = local || (url && article && url.origin === article.origin &&
    url.pathname === article.pathname && url.search === article.search);
  if (!external && fragment && samePage) {
    let id = fragment;
    try {
      id = decodeURIComponent(fragment);
    } catch { /* Try the literal identifier before falling back to the website. */ }
    const target = doc.getElementById(id) ??
      Array.from(doc.getElementsByName(id)).find((node) => node.localName === "a");
    if (target) {
      target.scrollIntoView({ block: "start" });
      return;
    }
  }
  if (url) open(url.href);
}

function cleanContent(content: string): HTMLElement {
  const doc = new DOMParser().parseFromString(content, "text/html");
  doc.querySelectorAll(
    "script,style,iframe,frame,object,embed,form,input,button,textarea,select,meta,link,base,svg,math,template,area",
  ).forEach((node) => node.remove());
  for (const el of doc.body.querySelectorAll("*")) {
    for (const attr of Array.from(el.attributes)) {
      if (
        attr.name.startsWith("on") ||
        [
          "style",
          "srcdoc",
          "srcset",
          "formaction",
          "action",
          "ping",
          "autofocus",
          "contenteditable",
        ].includes(attr.name)
      ) el.removeAttribute(attr.name);
    }
    if (el instanceof HTMLImageElement) {
      const source = el.getAttribute("src") || "";
      if (!/^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,/i.test(source)) {
        el.removeAttribute("src");
        el.classList.add("pending-image");
      }
      el.removeAttribute("width");
      el.removeAttribute("height");
    }
    if (el instanceof HTMLAnchorElement) {
      const href = el.getAttribute("href") || "";
      if (!href.startsWith("#") && !webAddress(href)) el.removeAttribute("href");
      el.removeAttribute("target");
      el.removeAttribute("download");
      el.setAttribute("rel", "noreferrer noopener");
    }
    if (!["IMG", "A", "SOURCE"].includes(el.tagName)) el.removeAttribute("src");
  }
  renderMathInElement(doc.body);
  return doc.body;
}

function contentFor(article: Article, fullVersion: boolean): string {
  return fullVersion && article.full_content ? article.full_content : article.content;
}

export function articleTexts(article: Article, fullVersion: boolean): string[] {
  const body = cleanContent(contentFor(article, fullVersion));
  const title = body.ownerDocument.createElement("h1");
  title.textContent = article.title;
  return new ArticleTranslation(title, body).texts();
}

// Preserve the paragraph currently in view, even when translating preceding
// paragraphs doubles their height or changing the font reflows the entire page.
const landmarks =
  "main>header>h1,main>article :is(p,h1,h2,h3,h4,h5,h6,li,pre,figure,figcaption,tr,dt,dd,hr,img,.still-math-display)";
type Position = { y: number; index: number; top: number; bottom: boolean };
function position(doc: Document): Position {
  const win = doc.defaultView!;
  const y = win.scrollY;
  const bottom = y > 0 && doc.documentElement.scrollHeight - win.innerHeight - y < 2;
  if (y > 0 && !bottom) {
    const elements = doc.querySelectorAll(landmarks);
    for (let i = 0; i < elements.length; i++) {
      const rect = elements[i]!.getBoundingClientRect();
      if (rect.height && rect.bottom >= 24 && rect.top < win.innerHeight) {
        return { y, index: i, top: rect.top, bottom };
      }
    }
  }
  return { y, index: -1, top: 0, bottom };
}

function restore(doc: Document, at: Position | null, progress: number) {
  const win = doc.defaultView!;
  const max = Math.max(0, doc.documentElement.scrollHeight - win.innerHeight);
  const anchor = at && at.index >= 0 ? doc.querySelectorAll(landmarks)[at.index] : undefined;
  const y = at?.bottom
    ? max
    : anchor && at
    ? win.scrollY + anchor.getBoundingClientRect().top - at.top
    : at?.y ?? max * progress;
  win.scrollTo(0, y);
}

export class Reader {
  private iframe: HTMLIFrameElement;
  private article: Article | null = null;
  private progressTimer = 0;
  private lastProgress = 0;
  // While a frame loads, keep its target across cache and appearance updates.
  // null means resume by progress, undefined means the frame has settled.
  private restorePoint?: Position | null;
  private generation = 0;
  private fullVersion = true;
  private translation?: TranslationView;
  private layout?: ArticleTranslation;
  private appearance = "";
  private colors = paletteId();
  private mode: "light" | "dark" = "light";
  private source = "";
  private onProgress: (id: number, progress: number) => void;
  private onLink: (url: string) => void;
  private onKey: (event: KeyboardEvent) => void;
  constructor(
    container: HTMLElement,
    callbacks: {
      onProgress: (id: number, progress: number) => void;
      onLink: (url: string) => void;
      onKey: (event: KeyboardEvent) => void;
    },
  ) {
    this.iframe = document.createElement("iframe");
    this.iframe.className = "article-frame";
    this.iframe.title = "Article reader";
    // WebKit suppresses even listeners installed by the parent when the
    // sandbox disables scripting. The shell's CSP forbids all script sources
    // before any publisher nodes enter the document. No popups or top navigation.
    this.iframe.setAttribute("sandbox", "allow-same-origin allow-scripts");
    this.iframe.setAttribute("referrerpolicy", "no-referrer");
    container.replaceChildren(this.iframe);
    this.onProgress = callbacks.onProgress;
    this.onLink = callbacks.onLink;
    this.onKey = callbacks.onKey;
  }
  flush(): void {
    window.clearTimeout(this.progressTimer);
    if (this.article) this.onProgress(this.article.id, this.lastProgress);
  }
  clear(): void {
    if (!this.article) return;
    this.flush();
    this.article = null;
    this.restorePoint = undefined;
    this.translation = undefined;
    this.layout = undefined;
    this.source = "";
    this.generation++;
    // An empty srcdoc navigation can finish after the next article in WebKit.
    // Discard the old frame and its listeners without scheduling a blank load.
    const empty = this.iframe.cloneNode(false) as HTMLIFrameElement;
    empty.removeAttribute("srcdoc");
    this.iframe.replaceWith(empty);
    this.iframe = empty;
  }
  focus(): void {
    this.iframe.contentWindow?.focus();
  }
  scroll(amount: number): void {
    this.iframe.contentWindow?.scrollBy({ top: amount, behavior: "smooth" });
  }
  render(
    article: Article,
    settings: Settings,
    fullVersion = true,
    preserve = false,
    translation?: TranslationView,
  ): void {
    this.mode = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    this.colors = paletteId(settings["ui.palette"]);
    // Color changes don't affect layout. Apply them in place without reloading.
    const appearance = JSON.stringify([
      settings["ui.font_size"],
      settings["ui.line_width"],
      settings["ui.font"],
      article.title,
      article.author,
      article.feed_title,
      article.published_at,
    ]);
    const content = contentFor(article, fullVersion);
    const sameArticle = preserve && this.article?.id === article.id &&
      fullVersion === this.fullVersion;
    this.translation = translation;
    if (sameArticle && this.source === content && appearance === this.appearance) {
      // A batch arriving during the initial load will be read by onload below.
      // Later batches update only the affected text, never recreate the iframe.
      this.article = article;
      const doc = this.iframe.contentDocument;
      if (this.layout && doc?.defaultView) {
        paintPalette(doc.documentElement, this.colors, this.mode);
        const at = position(doc);
        this.layout.apply(translation);
        restore(doc, at, this.lastProgress);
      }
      return;
    }
    if (!sameArticle) {
      this.restorePoint = null;
    } else if (this.restorePoint === undefined) {
      const doc = this.iframe.contentDocument;
      this.restorePoint = this.layout && doc?.defaultView ? position(doc) : null;
    }
    if (this.article?.id !== article.id) this.flush();
    this.source = content;
    this.appearance = appearance;
    this.layout = undefined;
    this.article = article;
    this.fullVersion = fullVersion;
    if (!sameArticle) this.lastProgress = article.reading_progress || 0;
    const generation = ++this.generation;
    const size = Math.max(15, Math.min(28, Number(settings["ui.font_size"]) || 20));
    const width =
      ({ narrow: "580px", comfortable: "680px", wide: "820px" } as Record<string, string>)[
        settings["ui.line_width"] || "comfortable"
      ] || "680px";
    const family = settings["ui.font"] === "sans"
      ? '-apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif'
      : '"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif';
    const date = formatDate(article.published_at);
    const words = content.replace(/<[^>]*>/g, " ").trim().split(/\s+/).length;
    this.iframe.onload = () => {
      if (generation !== this.generation) return;
      const win = this.iframe.contentWindow, doc = this.iframe.contentDocument;
      if (!win || !doc || doc.documentElement.dataset.page !== String(generation)) return;
      paintPalette(doc.documentElement, this.colors, this.mode);
      const title = doc.querySelector<HTMLElement>("main>header>h1");
      const body = doc.querySelector<HTMLElement>("main>article");
      if (!title || !body) return;
      const activate = (event: MouseEvent) => {
        const node = event.target as Node | null;
        const el = node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
        const anchor = el?.closest("a[href]");
        if (!anchor) return;
        event.preventDefault();
        if (generation !== this.generation || !body.contains(anchor)) return;
        if (event.type === "auxclick" ? event.button !== 1 : event.button !== 0) return;
        followLink(
          doc,
          article.url,
          anchor.getAttribute("href") || "",
          event.metaKey || event.ctrlKey || event.button === 1,
          this.onLink,
        );
      };
      doc.addEventListener("click", activate, true);
      doc.addEventListener("auxclick", activate, true);
      doc.addEventListener("keydown", this.onKey);
      // Move already-sanitized DOM nodes into the protected shell. Never
      // interpolate publisher HTML into srcdoc or reparse it in the live frame.
      const cleaned = cleanContent(content);
      if (cleaned.hasChildNodes()) {
        const range = cleaned.ownerDocument.createRange();
        range.selectNodeContents(cleaned);
        body.replaceChildren(range.extractContents());
      }
      this.layout = new ArticleTranslation(title, body);
      this.layout.apply(this.translation);
      win.addEventListener("scroll", () => {
        if (generation !== this.generation || this.restorePoint !== undefined) return;
        const max = doc.documentElement.scrollHeight - win.innerHeight;
        this.lastProgress = max > 0 ? Math.min(1, Math.max(0, win.scrollY / max)) : 0;
        window.clearTimeout(this.progressTimer);
        this.progressTimer = window.setTimeout(() => {
          if (this.article?.id === article.id) this.onProgress(article.id, this.lastProgress);
        }, 450);
      }, { passive: true });
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (generation !== this.generation) return;
          restore(doc, this.restorePoint ?? null, this.lastProgress);
          this.restorePoint = undefined;
        })
      );
    };
    this.iframe.srcdoc =
      `<!doctype html><html lang="en" data-page="${generation}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; script-src 'none'; connect-src 'none'"><style>
      :root{--fg:var(--text)}
      *{box-sizing:border-box}html{scroll-behavior:auto;background:var(--bg)}body{margin:0;color:var(--fg);font-family:${family};font-size:${size}px;line-height:1.72;-webkit-font-smoothing:antialiased;overflow-wrap:break-word}main{max-width:${width};margin:0 auto;padding:56px 38px 90px}header{margin-bottom:34px}h1{font-family:"Iowan Old Style",Palatino,Georgia,serif;font-size:clamp(30px,4.8vw,43px);line-height:1.17;font-weight:600;letter-spacing:-.035em;margin:18px 0 22px;color:var(--fg)}.source{font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:11px;font-weight:650;text-transform:uppercase;letter-spacing:.13em;color:var(--accent)}.byline{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;flex-wrap:wrap;gap:6px 14px;color:var(--muted);font-size:11px;line-height:1.8}header:after{content:"";display:block;width:44px;height:1px;background:var(--line);margin-top:32px}p{margin:0 0 1.15em}h2,h3,h4{line-height:1.28;letter-spacing:-.015em;margin:1.7em 0 .7em;font-weight:600}h2{font-size:1.4em}h3{font-size:1.16em}a{color:var(--accent);text-decoration-color:color-mix(in srgb,var(--accent) 40%,transparent);text-underline-offset:3px}a:hover{text-decoration-color:var(--accent)}a:focus-visible{outline:2px solid var(--accent);outline-offset:4px}img,video{max-width:100%;height:auto;border-radius:5px;display:block;margin:1.6em auto}.pending-image{max-height:40px;font:12px -apple-system,sans-serif;color:var(--muted)}figure{margin:1.7em 0}figcaption{font:12px/1.5 -apple-system,sans-serif;color:var(--muted);text-align:center}blockquote{border-left:2px solid var(--accent);margin:1.5em 0;padding:.1em 0 .1em 1.2em;color:var(--muted)}blockquote p:last-child{margin-bottom:0}pre{overflow:auto;font-size:.75em;line-height:1.65;padding:20px;background:var(--sidebar);border:1px solid var(--line);border-radius:7px;white-space:pre}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.83em;background:var(--hover);padding:.1em .25em;border-radius:3px}pre code{padding:0;background:none;font-size:1em}table{display:block;overflow:auto;max-width:100%;border-collapse:collapse;font:14px/1.5 -apple-system,sans-serif;margin:1.8em 0}td,th{padding:11px 14px;border:1px solid var(--line);min-width:100px;text-align:left}th{background:var(--sidebar)}ul,ol{padding-left:1.4em;margin:1em 0 1.5em}li{padding-left:.2em;margin:.4em 0}hr{border:0;border-top:1px solid var(--line);margin:2em 0}sup{line-height:0;font-size:.7em}section.footnotes{font-size:.8em;border-top:1px solid var(--line);margin-top:3em;padding-top:1em}.endmark{display:flex;align-items:center;gap:15px;justify-content:center;margin:50px 0 0;color:var(--muted);font:10px -apple-system,sans-serif;letter-spacing:.12em}.endmark:before,.endmark:after{content:"";height:1px;width:24px;background:var(--line)}.empty{color:var(--muted);font-style:italic}::selection{background:var(--accent-soft)}@media(max-width:480px){main{padding:34px 25px 70px}h1{font-size:32px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}
      ${mathStyles}${translationStyles}</style></head><body><main><header><div class="source">${
        escapeHTML(article.feed_title)
      }</div><h1>${escapeHTML(article.title || "Untitled article")}</h1><div class="byline">${
        article.author ? `<span>${escapeHTML(article.author)}</span>` : ""
      }<span>${escapeHTML(date)}</span><span>${
        Math.max(1, Math.ceil(words / 230))
      } min read</span></div></header><article><p class="empty">This feed includes a headline only. Use “Full article” to load the story, or open the original website.</p></article><div class="endmark">YOU’VE REACHED THE END</div></main></body></html>`;
  }
  rerender(settings: Settings): void {
    if (this.article) this.render(this.article, settings, this.fullVersion, true, this.translation);
  }
}
function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}
