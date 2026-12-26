// Produce a locally signed app and optional disk image for Apple silicon or Intel.
import { rustNotices } from "./notices.ts";

Deno.chdir(new URL("../", import.meta.url));
const { version } = JSON.parse(await Deno.readTextFile("src-tauri/tauri.conf.json"));
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error("The release version must have the form major.minor.patch.");
}
async function run(command: string, args: string[]): Promise<void> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error(`${command} exited with ${result.code}`);
}
// Keep developer-specific source and registry paths out of Rust panic messages.
// Cargo's encoded form handles checkout paths that contain spaces.
const flags = Deno.env.get("CARGO_ENCODED_RUSTFLAGS")?.split("\x1f") ??
  Deno.env.get("RUSTFLAGS")?.split(/\s+/) ?? [];
const home = Deno.env.get("HOME");
if (home) flags.push(`--remap-path-prefix=${home}=/build`);
flags.push(`--remap-path-prefix=${Deno.cwd()}=/still`);
Deno.env.set("CARGO_ENCODED_RUSTFLAGS", flags.filter(Boolean).join("\x1f"));
await run("cargo", ["tauri", "build", "--bundles", "app"]);
const app = "src-tauri/target/release/bundle/macos/Still.app";
await run("codesign", ["--verify", "--deep", "--strict", app]);
await Deno.mkdir("release", { recursive: true });
try {
  await Deno.remove("release/Still.app", { recursive: true });
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
await run("ditto", [app, "release/Still.app"]);
await Deno.copyFile("README.md", "release/Read me.md");
await Deno.writeTextFile("release/Third-party notices.txt", await rustNotices());
if (Deno.args.includes("--dmg")) {
  const staging = await Deno.makeTempDir({ dir: "release", prefix: ".still-dmg-" });
  try {
    await run("ditto", [app, `${staging}/Still.app`]);
    await Deno.symlink("/Applications", `${staging}/Applications`);
    await Deno.copyFile("README.md", `${staging}/Read me.md`);
    await Deno.copyFile("release/Third-party notices.txt", `${staging}/Third-party notices.txt`);
    const arch = Deno.build.arch === "aarch64" ? "Apple-Silicon" : "Intel";
    const filename = `Still-${version}-${arch}.dmg`;
    const image = `release/${filename}`;
    await run("hdiutil", [
      "create",
      "-volname",
      "Still",
      "-srcfolder",
      staging,
      "-ov",
      "-format",
      "UDZO",
      image,
    ]);
    await run("hdiutil", ["verify", image]);
    const digest = await crypto.subtle.digest("SHA-256", await Deno.readFile(image));
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    await Deno.writeTextFile(`${image}.sha256`, `${hash}  ${filename}\n`);
  } finally {
    await Deno.remove(staging, { recursive: true });
  }
}
console.log("Ready: release/Still.app");
