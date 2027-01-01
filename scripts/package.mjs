/**
 * Builds the files of a release for Windows: node scripts/package.mjs
 *
 * The result in dist/release contains the program with its licences, the
 * unsigned extension and their checksums.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = "x86_64-pc-windows-msvc";
const OUT = path.join(ROOT, "dist/release");

const run = (program, args, options = {}) =>
  execFileSync(program, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "inherit"], ...options });

/** Builds the program without paths of this computer inside. */
function build() {
  const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), ".cargo");
  const flags = [
    "-Ctarget-feature=+crt-static",
    `--remap-path-prefix=${path.join(cargoHome, "registry", "src")}=registry`,
    `--remap-path-prefix=${ROOT}=remote-lisek`,
  ];
  const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") };
  run("cargo", ["build", "--release", "--locked", "--target", TARGET], { env, stdio: "inherit" });
  const program = path.join(ROOT, "target", TARGET, "release/remote-lisek.exe");
  const content = readFileSync(program, "latin1").toLowerCase();
  for (const secret of [homedir(), ROOT]) {
    for (const form of [secret, secret.replaceAll("\\", "/")]) {
      if (content.includes(form.toLowerCase())) throw new Error(`the program contains the path ${form}`);
    }
  }
  return program;
}

/** Collects the licence texts of every library linked into the program. */
function notices() {
  const metadata = JSON.parse(run("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", TARGET]));
  const tree = run("cargo", ["tree", "--locked", "-p", "remote-lisek", "-e", "normal", "--target", TARGET, "--prefix", "none", "-f", "{p}"]);
  const used = new Set(tree.split(/\r?\n/).map((line) => line.split(" ").slice(0, 2).join(" ")));
  const parts = ["Remote Lisek contains the following libraries.\n"];
  const add = (title, directory) => {
    const files = readdirSync(directory).filter((file) => /^(licen[cs]e|copying|unlicense|notice|copyright)/i.test(file));
    const texts = files.filter((file) => /\.(txt|md|html)$|^[^.]+$|-[^.]+$/i.test(file)).map((file) => path.join(directory, file));
    const readable = texts.filter((file) => { try { readFileSync(file); return true; } catch { return false; } });
    if (!readable.length) throw new Error(`no licence text: ${title}`);
    parts.push(`${"=".repeat(78)}\n${title}\n`, ...readable.map((file) => `--- ${path.basename(file)}\n${readFileSync(file, "utf8").trim()}\n`));
  };
  for (const item of metadata.packages) {
    if (item.source && used.has(`${item.name} v${item.version}`)) add(`${item.name} ${item.version} (${item.license})`, path.dirname(item.manifest_path));
  }
  return parts.join("\n");
}

const { version } = JSON.parse(readFileSync(path.join(ROOT, "extension/manifest.json"), "utf8"));
if (!readFileSync(path.join(ROOT, "Cargo.toml"), "utf8").includes(`version = "${version}"`)) {
  throw new Error("the program and the extension have different versions");
}
rmSync(OUT, { recursive: true, force: true });
const name = `remote-lisek-${version}-windows-x64`;
const folder = path.join(OUT, name);
mkdirSync(folder, { recursive: true });
cpSync(build(), path.join(folder, "remote-lisek.exe"));
for (const file of ["LICENSE", "README.md"]) cpSync(path.join(ROOT, file), path.join(folder, file));
writeFileSync(path.join(folder, "THIRD-PARTY-LICENSES.txt"), notices());
const sysroot = run("rustc", ["--print", "sysroot"]).trim();
cpSync(path.join(sysroot, "share/doc/rust/COPYRIGHT-library.html"), path.join(folder, "RUST-LIBRARY-LICENSES.html"));
// The tar of Windows also writes zip archives; the one of Git does not.
run(path.join(process.env.SystemRoot, "System32/tar.exe"), ["-a", "-c", "-f", path.join(OUT, `${name}.zip`), "-C", OUT, name]);
rmSync(folder, { recursive: true });
run("npx --yes web-ext build --source-dir extension --artifacts-dir dist/release --filename remote-lisek-extension-{version}.zip --overwrite-dest", [], { shell: true });
const archives = readdirSync(OUT).filter((file) => file.endsWith(".zip"));
const sums = archives.map((file) => `${createHash("sha256").update(readFileSync(path.join(OUT, file))).digest("hex")}  ${file}\n`);
writeFileSync(path.join(OUT, "SHA256SUMS.txt"), sums.join(""));
console.log(sums.join(""));
