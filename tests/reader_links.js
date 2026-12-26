// WKWebView suppresses even parent-installed event listeners in a frame
// sandboxed without scripts. Exercise the rendered reader, not a URL parser.
const articleURL = "https://susam.net/26l.html";
const notes = "https://susam.net/tag/notes.html";
const april = "https://susam.net/26d.html";
const outside = "https://example.org/post?from=rss&lang=en#notes";
const article = {
  id: 17,
  feed_id: 1,
  feed_title: "Susam Pal",
  title: "Link fixture",
  url: articleURL,
  published_at: "2026-12-28",
  reading_progress: 0,
  content: [
    '<p><a id="notes" href="' + notes + '">monthly notes</a> ' +
    '<a id="april" href="' + april + '"><em>April</em></a></p>',
    '<p><a id="outside" download target="_blank" href="' + outside + '">Elsewhere</a></p>',
    '<a id="query" href="' + articleURL + '?view=extended#section">Extended</a>',
    '<a id="local" href="#foot%20note">Note</a>',
    '<a id="absolute" href="' + articleURL + '#section">Section</a>',
    '<a id="absent" href="#absent-on-feed">On the site</a>',
    '<a id="unsafe" href="javascript:window.__ran=true">Script</a>',
    '<a id="file" href="file:///test.txt">File</a>',
    '<a id="custom" href="custom:abc">Custom</a>',
    '<a id="data" href="data:text/plain,test">Data</a>',
    '<a id="malformed" href="https://[invalid">Malformed</a>',
    '<a id="userinfo" href="https://name@example.org/">Credentials</a>',
    '<a id="mail" href="mailto:test@example.invalid">Mail</a>',
    '<script>window.__ran=true</script><p onclick="window.__ran=true">Inert</p>',
    "<p>Filler paragraph.</p>".repeat(32),
    '<h2 id="foot note">First destination</h2>',
    "<p>Filler paragraph.</p>".repeat(32),
    '<h2 id="section">Second destination</h2>',
    "<p>Filler paragraph.</p>".repeat(32),
    '<a id="original" href="' + articleURL + '">Read on website</a>',
  ].join(""),
};
const checks = [], calls = [], keys = [], progress = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test) {
  const end = performance.now() + 2000;
  while (!test() && performance.now() < end) await wait(25);
  return test();
}
function check(name, ok, actual) {
  checks.push({ name, ok: Boolean(ok), ...(ok ? {} : { actual: String(actual) }) });
}
function report(error = "") {
  const ok = !error && checks.every((item) => item.ok);
  document.querySelector("#status").textContent = ok
    ? checks.length + " link checks passed"
    : error || checks.filter((item) => !item.ok).map((item) => item.name).join(", ");
  window.webkit.messageHandlers.stillMath.postMessage({ type: "report", ok, checks, error });
}

try {
  const { Reader } = await import("../dist/reader.js");
  const container = document.querySelector("#reader");
  const reader = new Reader(container, {
    onLink(url) {
      calls.push(url);
    },
    onProgress(id, value) {
      if (id === article.id) progress.push(value);
    },
    onKey(e) {
      keys.push(e.key);
    },
  });
  const frame = container.querySelector("iframe");
  reader.render(article, {});
  if (!await until(() => frame.contentDocument?.getElementById("original"))) {
    throw new Error("Reader did not finish loading");
  }
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  const find = (selector) => doc.querySelector(selector);
  const layout = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await layout();
  await layout();

  check("Article body stays out of the frame source", !frame.srcdoc.includes("monthly notes"));
  check(
    "Links cannot target windows or initiate downloads",
    !find("article a[target],article a[download]"),
  );
  check(
    "Publisher scripts and event attributes removed",
    !find("article script, article [onclick]") && !win.__ran,
  );
  check(
    "Sandbox disallows popups, forms and top-level navigation",
    frame.hasAttribute("sandbox") &&
      [...frame.sandbox].every((t) => ["allow-same-origin", "allow-scripts"].includes(t)),
  );
  // Verify CSP independently of the sanitizer by injecting a harmless canary
  // into the finished document. A publisher must never run scripts here.
  const probe = doc.createElement("script");
  probe.textContent = "window.__ran=true";
  doc.body.append(probe);
  const inline = doc.createElement("span");
  inline.setAttribute("onclick", "window.__ran=true");
  doc.body.append(inline);
  inline.click();
  await layout();
  check(
    "Live CSP rejects both script elements and inline handlers",
    !win.__ran &&
      find('meta[http-equiv="Content-Security-Policy"]').content.includes("script-src 'none'"),
  );
  probe.remove();
  inline.remove();

  function activate(selector, options = {}) {
    const event = new MouseEvent(options.button === 1 ? "auxclick" : "click", {
      view: win,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    find(selector).dispatchEvent(event);
    return event.defaultPrevented;
  }
  function opens(label, selector, url, options) {
    const before = calls.length;
    const handled = activate(selector, options);
    check(
      label,
      handled && calls.length === before + 1 && calls[before] === url,
      calls.slice(before),
    );
  }
  opens("Same-blog tag opens in the browser", "#notes", notes);
  opens("Nested emphasis opens its surrounding article link", "#april em", april);
  opens("Off-site query parameters and fragment survive", "#outside", outside);
  opens("A different query is a separate page", "#query", articleURL + "?view=extended#section");
  opens("Missing fragment falls back to publisher", "#absent", articleURL + "#absent-on-feed");
  opens(
    "Command-click opens even a local anchor in the browser",
    "#local",
    articleURL + "#foot%20note",
    { metaKey: true },
  );
  opens("Middle-click opens a local anchor in the browser", "#absolute", articleURL + "#section", {
    button: 1,
  });
  const beforeUnsafe = calls.length;
  for (const id of ["unsafe", "file", "custom", "data", "mail", "malformed", "userinfo"]) {
    const link = find("#" + id);
    check(id + " URL stripped", !link?.hasAttribute("href"));
    if (link && !link.hasAttribute("href")) link.click();
  }
  check("No unsupported scheme reached the browser", calls.length === beforeUnsafe && !win.__ran);

  const beforeReturn = calls.length;
  find("#notes").focus();
  window.webkit.messageHandlers.stillMath.postMessage({ type: "enter" });
  await until(() => calls.length > beforeReturn);
  check(
    "Return on the focused link invokes a single browser action",
    calls.length === beforeReturn + 1 && calls[beforeReturn] === notes,
    calls.slice(beforeReturn),
  );
  check("Reader keyboard callback received Return", keys.includes("Enter"), keys);

  const beforeJump = calls.length;
  for (const [link, target] of [["#local", "foot note"], ["#absolute", "section"]]) {
    const handled = activate(link);
    const reached = await until(() =>
      Math.abs(doc.getElementById(target).getBoundingClientRect().top) < 3
    );
    check(
      link + " jumps to the correct local target",
      handled && reached && calls.length === beforeJump,
      win.scrollY,
    );
  }
  win.scrollTo(0, doc.documentElement.scrollHeight);
  await layout();
  check(
    "Scrolling delivers the article progress callback",
    await until(() => progress.at(-1) > 0.99),
    progress,
  );
  const y = win.scrollY;
  opens("Read on website opens the original URL", "#original", articleURL);
  await wait(300);
  check(
    "Opening the footer does not navigate or reset the reader",
    y > 0 && frame.contentDocument === doc && Math.abs(win.scrollY - y) < 2,
    win.scrollY,
  );
  // A cached version may replace the initial frame before the first paint.
  // Its placeholder scroll position must not overwrite the saved fraction.
  const resumed = { ...article, id: 18, reading_progress: 0.36 };
  reader.render(resumed, {});
  frame.addEventListener("load", () => {
    const cached = { ...resumed, content: resumed.content + '<p id="cached">Cached</p>' };
    queueMicrotask(() => reader.render(cached, {}, true, true));
  }, { once: true });
  check(
    "A cached article arriving during startup preserves saved progress",
    await until(() => {
      const d = frame.contentDocument, w = frame.contentWindow;
      return d?.getElementById("cached") &&
        Math.abs(w.scrollY / (d.documentElement.scrollHeight - w.innerHeight) - 0.36) < 0.003;
    }),
  );
  report();
} catch (error) {
  report(String(error) + "\n" + error.stack);
}
