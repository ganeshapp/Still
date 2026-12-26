import { renderFormula, splitMath } from "../src/math.ts";
import fixture from "./fixtures/math/susam-msc-maths.json" with { type: "json" };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(actual: unknown, expected: unknown, message: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${message}\nExpected: ${JSON.stringify(expected)}\nActual: ${JSON.stringify(actual)}`,
  );
}

function assertInertMarkup(markup: string): void {
  assert(!/<(?:script|iframe|object|embed|img|svg|a)\b/i.test(markup), "No active HTML");
  assert(!/\s(?:on\w+|href|xlink:href|src|style)\s*=/i.test(markup), "No active attributes");
}

for (const sample of fixture.cases) {
  Deno.test(`reported article: ${sample.id}`, () => {
    const parts = splitMath(sample.input);
    const formulas = parts.filter((part) => part.kind === "math");
    assertEquals(formulas.length, 1, "Exactly one expression is recognized");
    const formula = formulas[0];
    assert(formula, "The formula exists");
    assertEquals(formula.source, sample.input, "Fallback preserves original delimiters");
    assertEquals(formula.tex.trim(), sample.tex.trim(), "TeX remains intact");
    assertEquals(formula.display, sample.display, "Inline/display mode matches the source");

    const markup = renderFormula(formula.tex, formula.display);
    assert(markup !== null, "The formula renders without publisher scripts or macros");
    assert(markup.includes("<math"), "Output contains native MathML");
    for (const tag of sample.expectedMathMLTags) {
      assert(markup.includes(`<${tag}`), `Output contains ${tag}`);
    }
    assertInertMarkup(markup);
  });
}

Deno.test("plain text, prices, escaped delimiters, and unfinished TeX stay unchanged", () => {
  const cases = [
    "The subscription costs $5 and the annual discount is $10.",
    "Use $variable and ${expression} in this example.",
    String.raw`Escaped \\( x + y \\) and \\[ x + y \\] are text.`,
    String.raw`An unfinished formula: \( x + y`,
    String.raw`An unfinished block: \[ x + y`,
    String.raw`An unfinished environment: \begin{align*} x &= y`,
    "Ordinary words, parentheses (x), and brackets [y].",
  ];
  for (const input of cases) {
    const parts = splitMath(input);
    assert(parts.every((part) => part.kind === "text"), `Preserve as text: ${input}`);
    assertEquals(
      parts.map((part) => part.text).join(""),
      input,
      "Text is not dropped or rewritten",
    );
  }
});

Deno.test("mixed inline and display expressions preserve their surrounding prose", () => {
  const source = String.raw`First \(x\), then \[\frac{1}{2}\], finally $$y^2$$.`;
  const parts = splitMath(source);
  assertEquals(
    parts.filter((part) => part.kind === "math").map((part) => ({
      tex: part.tex.trim(),
      display: part.display,
    })),
    [
      { tex: "x", display: false },
      { tex: String.raw`\frac{1}{2}`, display: true },
      { tex: "y^2", display: true },
    ],
    "Recognize supported delimiters in order",
  );
  assertEquals(
    parts.map((part) => part.kind === "text" ? part.text : part.source).join(""),
    source,
    "All source characters survive tokenization",
  );
});

Deno.test("adjacent expressions remain distinct", () => {
  const parts = splitMath(String.raw`\(x\)\(y\)\[z\]`);
  assertEquals(parts.filter((part) => part.kind === "math").map((part) => part.tex.trim()), [
    "x",
    "y",
    "z",
  ], "Each delimiter pair creates one formula");
});

Deno.test("unsupported and malformed TeX return a recoverable fallback", () => {
  for (
    const tex of [
      String.raw`\stillUndefinedCommand{x}`,
      String.raw`\frac{1}{`,
      String.raw`\begin{aligned}x&=1`,
    ]
  ) {
    assertEquals(renderFormula(tex, false), null, "The caller can retain the original source");
  }
});

Deno.test("untrusted TeX cannot create links, images, styles, or executable HTML", () => {
  const expressions = [
    String.raw`\href{javascript:alert(1)}{click}`,
    String.raw`\href{https://example.com/track}{click}`,
    String.raw`\url{https://example.com/track}`,
    String.raw`\includegraphics{https://example.com/track.png}`,
    String.raw`\htmlStyle{background:url(https://example.com/track)}{x}`,
    String.raw`\htmlId{unsafe}{x}`,
    String.raw`\text{<script>alert(1)</script>}`,
  ];
  for (const tex of expressions) {
    const markup = renderFormula(tex, false);
    if (markup !== null) assertInertMarkup(markup);
  }
});

Deno.test("recursive macro expansion is bounded", () => {
  assertEquals(
    renderFormula(String.raw`\def\again{\again}\again`, false),
    null,
    "Recursive macros fail instead of hanging the reader",
  );
});

Deno.test("macro definitions never leak between formulas or articles", () => {
  assert(
    renderFormula(String.raw`\gdef\stillfixturemacro{x}\stillfixturemacro`, false) !== null,
    "Local macro use can render",
  );
  assertEquals(
    renderFormula(String.raw`\stillfixturemacro`, false),
    null,
    "A later formula cannot inherit a previous formula's definitions",
  );
});

Deno.test("large malformed math preserves all source when the parser budget is exhausted", () => {
  const input = String.raw`\(`.repeat(16_000);
  const parts = splitMath(input);
  assertEquals(
    parts.map((part) => part.kind === "text" ? part.text : part.source).join(""),
    input,
    "Unmatched openers are never discarded",
  );
  assert(parts.every((part) => part.kind === "text"), "No incomplete formula is rendered");
});

Deno.test("parser budget preserves a valid prefix and the unprocessed article tail", () => {
  const prefix = String.raw`A formula: \(x + 1\). `;
  const malformed = String.raw`\(`.repeat(16_000);
  const suffix = String.raw` Text after malformed math: \[y^2\]`;
  const input = prefix + malformed + suffix;
  const parts = splitMath(input);
  assertEquals(
    parts.map((part) => part.kind === "text" ? part.text : part.source).join(""),
    input,
    "Valid and unprocessed source remains recoverable",
  );
  const formulas = parts.filter((part) => part.kind === "math");
  assertEquals(
    formulas.map((part) => part.tex.trim()),
    ["x + 1"],
    "The early valid formula renders; the remaining source is preserved as text",
  );
});

Deno.test("parser bounds the number of equations while preserving excess input", () => {
  const input = String.raw`\(x\) `.repeat(501);
  const parts = splitMath(input);
  const formulas = parts.filter((part) => part.kind === "math");
  assert(formulas.length > 0 && formulas.length <= 500, "At most 500 formulas are parsed");
  assertEquals(
    parts.map((part) => part.kind === "text" ? part.text : part.source).join(""),
    input,
    "Excess equations remain visible in their original notation",
  );
});
