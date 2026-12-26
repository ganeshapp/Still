// @ts-types="./vendor/katex/katex.d.ts"
import katex from "./vendor/katex/katex.mjs";

export type MathPart =
  | { kind: "text"; text: string }
  | { kind: "math"; tex: string; source: string; display: boolean };

const MAX_FORMULA_LENGTH = 16_384;
const MAX_FORMULAS = 500;
const MAX_ARTICLE_MATH_LENGTH = 131_072;
const rendered = new Map<string, string | null>();
type ScanBudget = { characters: number; attempts: number };
const scanBudget = (): ScanBudget => ({
  characters: MAX_ARTICLE_MATH_LENGTH * 2,
  attempts: MAX_FORMULAS,
});

function escaped(text: string, position: number): boolean {
  let slashes = 0;
  while (position > 0 && text[--position] === "\\") slashes++;
  return slashes % 2 === 1;
}

function closingDelimiter(
  text: string,
  start: number,
  closing: string,
  budget: ScanBudget,
): number {
  let braces = 0;
  const limit = Math.min(text.length, start + MAX_FORMULA_LENGTH + closing.length);
  for (let i = start; i < limit; i++) {
    if (--budget.characters < 0) return -1;
    if (braces === 0 && text.startsWith(closing, i)) return i;
    if (text[i] === "\\") i++;
    else if (text[i] === "{") braces++;
    else if (text[i] === "}") braces = Math.max(0, braces - 1);
  }
  return -1;
}

/** Explicit TeX delimiters only: a single dollar sign is ordinary currency. */
export function splitMath(text: string, budget: ScanBudget = scanBudget()): MathPart[] {
  const parts: MathPart[] = [];
  const opening =
    /\\\(|\\\[|\$\$|\\begin\{(?:equation\*?|align\*?|alignat\*?|gather\*?|multline\*?)\}/g;
  let consumed = 0;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    if (escaped(text, match.index)) continue;
    // Malformed openers must not cause repeated scans of an arbitrarily large article.
    // Leave anything beyond the shared article budget intact as ordinary text.
    if (budget.characters <= 0 || --budget.attempts < 0) break;
    const delimiter = match[0];
    const environment = delimiter.startsWith("\\begin{");
    const closing = environment
      ? `\\end{${delimiter.slice(7, -1)}}`
      : delimiter === "\\("
      ? "\\)"
      : delimiter === "\\["
      ? "\\]"
      : "$$";
    const start = match.index + delimiter.length;
    const end = closingDelimiter(text, start, closing, budget);
    if (end === -1) continue;
    if (match.index > consumed) {
      parts.push({ kind: "text", text: text.slice(consumed, match.index) });
    }
    const source = text.slice(match.index, end + closing.length);
    parts.push({
      kind: "math",
      tex: environment ? source : text.slice(start, end),
      source,
      display: delimiter !== "\\(",
    });
    consumed = end + closing.length;
    opening.lastIndex = consumed;
  }
  if (consumed < text.length || parts.length === 0) {
    parts.push({ kind: "text", text: text.slice(consumed) });
  }
  return parts;
}

/** Pure conversion: no publisher scripts, external resources, or shared macros. */
export function renderFormula(tex: string, display: boolean): string | null {
  if (tex.length > MAX_FORMULA_LENGTH) return null;
  const key = `${display ? "display" : "inline"}:${tex}`;
  if (rendered.has(key)) return rendered.get(key)!;
  let result: string | null;
  try {
    result = katex.renderToString(tex, {
      displayMode: display,
      output: "mathml",
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxExpand: 1000,
      maxSize: 10,
      macros: {},
    });
  } catch {
    result = null;
  }
  if (rendered.size >= 256) rendered.delete(rendered.keys().next().value!);
  rendered.set(key, result);
  return result;
}

const MATH_NAMESPACE = "http://www.w3.org/1998/Math/MathML";
const mathTags = new Set([
  "math",
  "semantics",
  "annotation",
  "mrow",
  "mi",
  "mn",
  "mo",
  "mtext",
  "mspace",
  "mstyle",
  "mfrac",
  "msqrt",
  "mroot",
  "msub",
  "msup",
  "msubsup",
  "munder",
  "mover",
  "munderover",
  "mtable",
  "mtr",
  "mtd",
  "menclose",
  "mpadded",
  "mphantom",
  "mmultiscripts",
  "mprescripts",
  "none",
  "merror",
]);
const mathAttributes = new Set([
  "xmlns",
  "display",
  "mathvariant",
  "mathsize",
  "mathcolor",
  "mathbackground",
  "scriptlevel",
  "displaystyle",
  "stretchy",
  "symmetric",
  "fence",
  "separator",
  "largeop",
  "movablelimits",
  "accent",
  "accentunder",
  "lspace",
  "rspace",
  "linethickness",
  "bevelled",
  "width",
  "height",
  "depth",
  "voffset",
  "rowalign",
  "columnalign",
  "rowspacing",
  "columnspacing",
  "rowlines",
  "columnlines",
  "frame",
  "framespacing",
  "equalrows",
  "equalcolumns",
  "side",
  "minsize",
  "maxsize",
  "encoding",
  "columnspan",
  "rowspan",
  "notation",
  "form",
]);

function mathElement(document: Document, markup: string): Element | null {
  const template = document.createElement("template");
  template.innerHTML = markup;
  const math = template.content.querySelector("math");
  if (!math) return null;
  for (const element of [math, ...math.querySelectorAll("*")]) {
    if (element.namespaceURI !== MATH_NAMESPACE || !mathTags.has(element.localName)) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      if (!mathAttributes.has(attribute.name)) element.removeAttribute(attribute.name);
    }
    // TeX annotations are text only, never annotation-xml/embedded HTML.
    if (element.localName === "annotation") element.textContent = element.textContent;
  }
  return math;
}

/** Called only AFTER publisher HTML has passed the reader sanitizer. */
export function renderMathInElement(root: HTMLElement): void {
  const document = root.ownerDocument;
  const walker = document.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const textNodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest("pre,code,kbd,samp,script,style,textarea,math,.still-math")) {
      continue;
    }
    if (/\\[([]|\$\$|\\begin\{/.test(node.textContent || "")) textNodes.push(node as Text);
  }
  let count = 0;
  let total = 0;
  const budget = scanBudget();
  for (const node of textNodes) {
    const parts = splitMath(node.data, budget);
    if (!parts.some((part) => part.kind === "math")) continue;
    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      if (part.kind === "text") {
        fragment.append(document.createTextNode(part.text));
        continue;
      }
      const wrapper = document.createElement("span");
      wrapper.className = `still-math ${part.display ? "still-math-display" : "still-math-inline"}`;
      total += part.tex.length;
      const markup = ++count <= MAX_FORMULAS && total <= MAX_ARTICLE_MATH_LENGTH
        ? renderFormula(part.tex, part.display)
        : null;
      const math = markup ? mathElement(document, markup) : null;
      if (math) wrapper.append(math);
      else {
        wrapper.classList.add("math-fallback");
        wrapper.textContent = part.source;
        wrapper.title = "This equation could not be typeset. Its original notation is shown.";
      }
      fragment.append(wrapper);
    }
    node.replaceWith(fragment);
  }
}

export const mathStyles = `
  .still-math{color:inherit;overflow-wrap:normal}
  .still-math math{font-family:"STIX Two Math","STIXGeneral",math;font-size:1em;color:inherit}
  .still-math-inline{display:inline}
  .still-math-display{display:block;max-width:100%;overflow-x:auto;overflow-y:hidden;padding:.5em 0;margin:1.2em 0;text-align:center}
  .still-math-display math{margin:0 auto;min-width:max-content}
  .math-fallback{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.8em;white-space:pre-wrap;overflow-wrap:anywhere}
`;
