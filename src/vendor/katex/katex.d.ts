/** Minimal public API declarations for the vendored KaTeX ES module. */
export interface KatexOptions {
  displayMode?: boolean;
  output?: "mathml" | "html" | "htmlAndMathml";
  throwOnError?: boolean;
  errorColor?: string;
  trust?: boolean;
  strict?: "ignore" | "warn" | "error";
  maxSize?: number;
  maxExpand?: number;
  macros?: Record<string, string>;
}
export function renderToString(expression: string, options?: KatexOptions): string;
export const version: string;
declare const katex: {
  renderToString: typeof renderToString;
  version: typeof version;
};
export default katex;
