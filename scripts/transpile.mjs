import { stripTypeScriptTypes } from "node:module";
import { readdir, readFile, writeFile } from "node:fs/promises";

for (const entry of await readdir("src", { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
  const source = await readFile(`src/${entry.name}`, "utf8");
  const javascript = stripTypeScriptTypes(source, { mode: "strip" })
    .replace(/(from\s+["'][^"']+)\.ts(["'])/g, "$1.js$2");
  const name = entry.name === "main.ts" ? "app.js" : entry.name.replace(/\.ts$/, ".js");
  const output = `dist/${name}`;
  const previous = await readFile(output, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (previous !== javascript) await writeFile(output, javascript);
}
