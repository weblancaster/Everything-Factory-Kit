import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// Builds dist/ui-<version>.tar from desktop/ui/dist for `efk ui install`. Local only: no upload.
// The sha256 mirrors Go's uibundle.TreeHash (sorted "<path>\0<sha256 hex>\n" records).

export type UiManifest = { version: string; min_shell: string; sha256: string };

export function defaultVersion(shell: string, now = new Date()): string {
  const ts = now.toISOString().replace(/\.\d+Z$/, "").replace(/[-:T]/g, "");
  return `${shell}-ui.${ts}`;
}

export function walk(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p).split(sep).join("/")];
  });
}

export function treeHash(files: Map<string, Uint8Array>): string {
  const h = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    h.update(`${name}\0${createHash("sha256").update(files.get(name)!).digest("hex")}\n`);
  }
  return h.digest("hex");
}

export function makeManifest(version: string, minShell: string, files: Map<string, Uint8Array>): UiManifest {
  return { version, min_shell: minShell, sha256: treeHash(files) };
}

function octal(n: number, len: number): string {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

// Minimal ustar writer (regular files, names <= 100 bytes).
export function tar(entries: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [name, body] of entries) {
    if (Buffer.byteLength(name) > 100) throw new Error(`path too long for tar: ${name}`);
    const hd = Buffer.alloc(512);
    hd.write(name, 0);
    hd.write(octal(0o644, 8), 100);
    hd.write(octal(0, 8), 108);
    hd.write(octal(0, 8), 116);
    hd.write(octal(body.length, 12), 124);
    hd.write(octal(0, 12), 136);
    hd.write("        ", 148);
    hd.write("0", 156);
    hd.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const b of hd) sum += b;
    hd.write(octal(sum, 7).slice(0, 6) + "\0 ", 148);
    parts.push(hd, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const dist = join(root, "ui", "dist");
  const conf = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const version = process.env.UI_VERSION ?? defaultVersion(conf.version);
  const minShell = process.env.UI_MIN_SHELL ?? conf.version;
  const files = new Map(walk(dist).map((n) => [n, readFileSync(join(dist, n))] as [string, Uint8Array]));
  if (!files.has("index.html")) throw new Error("ui/dist/index.html missing; run `bun run build` first");
  const manifest = makeManifest(version, minShell, files);
  const out = resolve(root, "..", "dist", `ui-${version}.tar`);
  mkdirSync(resolve(root, "..", "dist"), { recursive: true });
  writeFileSync(out, tar([["ui-manifest.json", Buffer.from(JSON.stringify(manifest))], ...files]));
  console.log(out);
}
