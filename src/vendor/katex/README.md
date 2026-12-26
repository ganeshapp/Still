# KaTeX 0.19.1

`katex.mjs` is the unmodified prebuilt ES module from the official KaTeX release. The MIT license is retained in `LICENSE`. `katex.d.ts` is a minimal declaration of the public API used by Still.

- Release: https://github.com/KaTeX/KaTeX/releases/tag/v0.19.1
- Released: 2026-10-23
- Archive: https://github.com/KaTeX/KaTeX/releases/download/v0.19.1/katex.tar.gz
- License: https://raw.githubusercontent.com/KaTeX/KaTeX/v0.19.1/LICENSE
- Security guidance: https://katex.org/docs/security
- Retrieved: 2026-12-12

SHA-256 checksums:

```text
751e29ffb0c5bc184f08692a0aa905ff86a59ced07f635a27e72a7b7bc53036c  katex.tar.gz
5f0c3749f8b28ce1a63b68de34d3950bb4aa1a9e0130865e4b09ecc9a250c8b7  katex.mjs
766ccc1f306c885aa45542a9846bbd0a505b27a0374f146778171c2254ce18e3  LICENSE
```

The archive hash was verified against the digest in GitHub's official release metadata before extracting the module.

Still uses MathML output, rendered by macOS WebKit. This module is bundled with the application and needs no npm installation, CDN connection, remote stylesheet, or downloaded font. Run the renderer in the trusted app before creating the script-free article iframe, with `trust: false` and bounded `maxExpand`/`maxSize`. Keep the original text if a formula cannot be rendered; never insert an error message as HTML.

In Deno TypeScript code, annotate the import with `// @ts-types="./vendor/katex/katex.d.ts"` (adjust the relative path as needed).
