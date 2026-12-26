// Collect the license files from the exact crates Cargo resolved for this Mac.
// Include build-time dependencies too. Identical texts share a single entry.
type Crate = {
  name: string;
  version: string;
  source: string | null;
  license: string | null;
  manifest_path: string;
};

export async function rustNotices(): Promise<string> {
  const metadata = await new Deno.Command("cargo", {
    args: [
      "metadata",
      "--format-version=1",
      "--locked",
      "--offline",
      "--filter-platform",
      Deno.build.target,
      "--manifest-path",
      "src-tauri/Cargo.toml",
    ],
    stderr: "inherit",
  }).output();
  if (!metadata.success) throw new Error("Unable to read the locked dependency list.");
  const { packages }: { packages: Crate[] } = JSON.parse(new TextDecoder().decode(metadata.stdout));
  const notices = new Map<string, string[]>();
  const index = [
    "Still • Rust dependency notices",
    "",
    "These are the dependencies used to build this release, including build tools.",
    "Source links point to the exact versions distributed by the original projects.",
    "The license and copyright texts follow the package list.",
    "",
  ];
  for (const pkg of packages) {
    if (!pkg.source) continue;
    const label = `${pkg.name} ${pkg.version}`;
    index.push(
      `${label}  (${pkg.license ?? "see notices"})`,
      `https://crates.io/crates/${pkg.name}/${pkg.version}`,
    );
    const root = pkg.manifest_path.slice(0, pkg.manifest_path.lastIndexOf("/"));
    const files: string[] = [];
    for await (const entry of Deno.readDir(root)) {
      if (entry.isFile && /^(licen[sc]e|copying|copyright|notice)/i.test(entry.name)) {
        files.push(`${root}/${entry.name}`);
      }
    }
    if (!files.length) {
      // Some workspaces ship their notices only in the upstream repository.
      const family = /^(block2|dispatch2|objc2(?:-.*)?)$/.test(pkg.name) ? "objc2" : pkg.name;
      files.push(`docs/rust-licenses/${family}.txt`);
    }
    for (const file of files.sort()) {
      const text = (await Deno.readTextFile(file)).trim();
      if (!text) throw new Error(`Missing license text for ${label}`);
      const labels = notices.get(text) ?? [];
      labels.push(label);
      notices.set(text, labels);
    }
  }
  for (const [text, packages] of notices) {
    index.push("", "=".repeat(72), packages.join(", "), "", text);
  }
  return index.join("\n") + "\n";
}
