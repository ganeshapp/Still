// Installed build tools only: no package manager or runtime downloads.
const root = new URL("../", import.meta.url);
Deno.chdir(root);
await Deno.mkdir("dist", { recursive: true });
const check = await new Deno.Command(Deno.execPath(), {
  args: ["check", "src/main.ts"],
  stdout: "inherit",
  stderr: "inherit",
}).output();
if (!check.success) Deno.exit(check.code);
// Node's built-in TypeScript eraser needs no downloaded compiler or bundler.
// The browser supports ES modules directly; there is nothing to bundle.
const bundle = await new Deno.Command("node", {
  args: ["--disable-warning=ExperimentalWarning", "scripts/transpile.mjs"],
  stdout: "inherit",
  stderr: "inherit",
}).output();
if (!bundle.success) Deno.exit(bundle.code);
async function copyIfChanged(source: string, destination: string): Promise<void> {
  const content = await Deno.readTextFile(source);
  let previous: string | null = null;
  try {
    previous = await Deno.readTextFile(destination);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (content !== previous) await Deno.writeTextFile(destination, content);
}
await copyIfChanged("index.html", "dist/index.html");
for await (const entry of Deno.readDir("src")) {
  if (entry.isFile && entry.name.endsWith(".css")) {
    await copyIfChanged(`src/${entry.name}`, `dist/${entry.name}`);
  }
}
// The pinned math renderer is bundled locally; publisher scripts remain blocked.
for (const name of ["katex.mjs", "LICENSE", "README.md"]) {
  await Deno.mkdir("dist/vendor/katex", { recursive: true });
  await copyIfChanged(`src/vendor/katex/${name}`, `dist/vendor/katex/${name}`);
}
console.log("Still frontend built into dist/.");
