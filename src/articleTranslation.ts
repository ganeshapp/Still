// A translation key is a plain-text fragment. Never send serialized article HTML
// or convert translated text to HTML, even when it looks like markup.
export type ReadingMode = "original" | "translated" | "bilingual";
export type TranslationView = {
  mode: ReadingMode;
  values: ReadonlyMap<string, string>;
  target: string;
};

const BLOCK =
  "address,article,aside,blockquote,caption,dd,details,div,dl,dt,figcaption,figure,footer,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,summary,table,tbody,td,tfoot,th,thead,tr,ul,.still-math-display";
const PROTECTED =
  "pre,code,kbd,samp,var,script,style,textarea,math,svg,rt,rp,.still-math,.notranslate,[translate=no],[hidden],[aria-hidden=true]";
const MAX_UNITS = 1_600;

type Part = { source: string; key?: string };
type Fragment = { node: Text | null; source: string; parts: Part[] };
type Run = {
  nodes: ChildNode[];
  fragments: Fragment[];
  translation?: HTMLElement;
  results?: string[];
  mode?: ReadingMode;
  target?: string;
};

// Split only oversized strings. Prefer sentence/word boundaries and never cut a
// UTF-16 surrogate pair in half. The untrimmed source remains the fallback.
function splitText(source: string): Part[] {
  const parts: Part[] = [];
  function prose(text: string) {
    while (text.length) {
      let end = Math.min(MAX_UNITS, text.length);
      if (end < text.length) {
        let space = -1, punctuation = -1;
        for (let i = end - 1; i >= MAX_UNITS / 2; i--) {
          if (/[。！？.!?]/u.test(text[i]!)) {
            punctuation = i;
            break;
          }
          if (space < 0 && /\s/u.test(text[i]!)) space = i;
        }
        if (punctuation >= 0) end = punctuation + 1;
        else if (space >= 0) end = space + 1;
        else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      }
      const raw = text.slice(0, end);
      const key = raw.trim();
      parts.push({ source: raw, key: /\p{L}/u.test(key) ? key : undefined });
      text = text.slice(end);
    }
  }
  // Preserve visible web and mail addresses as well as their link destinations.
  if (!/@|https?:\/\/|www\./i.test(source)) {
    prose(source);
    return parts;
  }
  const address =
    /(?:https?:\/\/|www\.)[^\s<>"，。！？；、（）]+|[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}/gi;
  let start = 0;
  for (const match of source.matchAll(address)) {
    prose(source.slice(start, match.index));
    parts.push({ source: match[0] });
    start = match.index + match[0].length;
  }
  prose(source.slice(start));
  return parts;
}

function collectFragments(nodes: ChildNode[]): Fragment[] {
  const fragments: Fragment[] = [];
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const source = (node as Text).data;
      if (!source) return;
      const parts = /\p{L}/u.test(source) ? splitText(source) : [];
      fragments.push({ node: node as Text, source, parts });
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element;
      if (element.matches("br,img,picture,video,audio")) {
        fragments.push({ node: null, source: " ", parts: [] });
      } else if (element.matches(PROTECTED)) {
        // Fixed tokens take part in spacing but are never sent for translation.
        const source = element.matches(".still-math") ? "x" : element.textContent || " ";
        fragments.push({ node: null, source, parts: [] });
      } else node.childNodes.forEach(visit);
    }
  }
  nodes.forEach(visit);
  return fragments;
}

// A run is the inline content of one paragraph, heading, list item, caption,
// table cell, or a stretch of bare text between nested blocks.
function collectRuns(root: HTMLElement, runs: Run[]) {
  if (root.matches(PROTECTED)) return;
  let inline: ChildNode[] = [];
  function finish() {
    const fragments = collectFragments(inline);
    if (fragments.some((fragment) => fragment.parts.some((part) => part.key))) {
      runs.push({ nodes: inline, fragments });
    }
    inline = [];
  }
  root.childNodes.forEach((node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as HTMLElement;
      if (element.matches(BLOCK) || element.querySelector(BLOCK)) {
        finish();
        collectRuns(element, runs);
        return;
      }
    }
    inline.push(node);
  });
  finish();
}

function translatedPart(part: Part, values: ReadonlyMap<string, string>): string {
  if (!part.key) return part.source;
  const result = values.get(part.key)?.trim();
  if (!result || result === part.key) return part.source;
  // A function replacement keeps literal "$&", "$1", etc. in translation output.
  return part.source.replace(part.key, () => result);
}

function renderFragment(fragment: Fragment, values: ReadonlyMap<string, string>): string {
  return fragment.parts.map((part) => translatedPart(part, values)).join("") || fragment.source;
}

function setText(fragment: Fragment, value: string) {
  if (fragment.node && fragment.node.data !== value) fragment.node.data = value;
}

function translatedRun(run: Run, view: TranslationView): string[] {
  const results = run.fragments.map((fragment) => renderFragment(fragment, view.values));
  // A Chinese author often writes “使用<a>文档</a>学习” with no boundary
  // spaces. After translation the adjacent English words must stay separate.
  if (!/^(zh|ja|th|lo|km|my)(-|$)/i.test(view.target)) {
    for (let i = 1; i < results.length; i++) {
      const before = results[i - 1]!, after = results[i]!;
      if (!/[\p{L}\p{N}.,!?;:)]$/u.test(before) || !/^[\p{L}\p{N}(]/u.test(after)) continue;
      if (after !== run.fragments[i]!.source) results[i] = " " + after;
      else if (before !== run.fragments[i - 1]!.source) results[i - 1] = before + " ";
    }
  }
  return results;
}

function applyRun(run: Run, view?: TranslationView) {
  const mode = view?.mode ?? "original";
  const target = view?.target ?? "";
  const results = mode === "original" || !view ? [] : translatedRun(run, view);
  if (
    run.mode === mode && run.target === target &&
    results.every((text, index) => text === run.results?.[index])
  ) return;
  run.mode = mode;
  run.target = target;
  run.results = results;
  run.translation?.remove();
  run.translation = undefined;
  run.fragments.forEach((fragment, i) => {
    setText(fragment, mode === "translated" ? results[i]! : fragment.source);
  });
  if (mode !== "bilingual" || results.every((text, i) => text === run.fragments[i]!.source)) {
    return;
  }
  const last = run.nodes.at(-1)!;
  const parallel = last.ownerDocument!.createElement("span");
  parallel.className = "still-parallel";
  parallel.lang = target;
  parallel.dir = "auto";
  // Copy only sanitized inline structure. Keep links and emphasis but don't
  // duplicate media, bookmark destinations, controls or accessibility IDs.
  for (const node of run.nodes) parallel.append(node.cloneNode(true));
  const copies = collectFragments(Array.from(parallel.childNodes));
  copies.forEach((fragment, i) => setText(fragment, results[i] ?? fragment.source));
  parallel.querySelectorAll("img,picture,audio,video,source").forEach((el) => el.remove());
  parallel.querySelectorAll("[id],[name]").forEach((el) => {
    el.removeAttribute("id");
    el.removeAttribute("name");
  });
  parallel.querySelectorAll("a:empty").forEach((el) => el.remove());
  last.after(parallel);
  run.translation = parallel;
}

export class ArticleTranslation {
  private readonly runs: Run[] = [];
  private readonly roots: HTMLElement[];
  private readonly languages: string[];

  constructor(title: HTMLElement, content: HTMLElement) {
    this.roots = [title, content];
    this.languages = this.roots.map((root) => root.lang);
  }

  private prepare() {
    if (!this.runs.length) this.roots.forEach((root) => collectRuns(root, this.runs));
  }

  texts(): string[] {
    this.prepare();
    const keys = new Set<string>();
    for (const run of this.runs) {
      for (const fragment of run.fragments) {
        for (const part of fragment.parts) if (part.key) keys.add(part.key);
      }
    }
    return Array.from(keys);
  }

  apply(view?: TranslationView): void {
    if (view && view.mode !== "original") this.prepare();
    if (!this.runs.length) return;
    this.roots.forEach((root, i) => {
      const lang = view?.mode === "translated" ? view.target : this.languages[i];
      if (lang) root.lang = lang;
      else root.removeAttribute("lang");
    });
    for (const run of this.runs) applyRun(run, view);
  }
}

export const translationStyles = `
  .still-parallel{display:block;margin:.4em 0 0;padding-inline-start:.8em;border-inline-start:2px solid var(--line);color:var(--fg);font-size:.96em;line-height:1.62;letter-spacing:normal}
  h1>.still-parallel,h2>.still-parallel,h3>.still-parallel,h4>.still-parallel,h5>.still-parallel,h6>.still-parallel{padding:0;border:0;line-height:1.35;font-size:.78em;font-weight:500;color:var(--accent)}
  figcaption .still-parallel{margin-top:.25em;padding:0;border:0}
`;
