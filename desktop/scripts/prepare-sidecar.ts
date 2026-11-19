import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const TARGET_TRIPLES: Record<string, { triple: string; exe: boolean }> = {
  "darwin-arm64": { triple: "aarch64-apple-darwin", exe: false },
  "darwin-x64": { triple: "x86_64-apple-darwin", exe: false },
  "linux-x64": { triple: "x86_64-unknown-linux-gnu", exe: false },
  "linux-arm64": { triple: "aarch64-unknown-linux-gnu", exe: false },
  "windows-x64": { triple: "x86_64-pc-windows-msvc", exe: true },
};

function repoRoot(): string {
  return resolve(import.meta.dir, "..", "..");
}

export function currentTargetKey(platform = process.platform, arch = process.arch): string {
  const normalizedArch = arch === "x64" || arch === "arm64" ? arch : arch;
  return `${platform}-${normalizedArch}`;
}

export function copySidecarForCurrentTarget(): { from: string; to: string; triple: string } {
  const root = repoRoot();
  const key = currentTargetKey();
  const mapped = TARGET_TRIPLES[key];
  if (!mapped) {
    throw new Error(`Unsupported platform/arch for sidecar: ${key}`);
  }

  const ext = mapped.exe ? ".exe" : "";
  const from = join(root, "dist", `efk-${key}${ext}`);
  const to = join(root, "desktop", "src-tauri", "binaries", `efk-${mapped.triple}${ext}`);
  if (!existsSync(from)) {
    throw new Error(`Missing sidecar binary at ${from}. Build it from the repo root first: \`GOOS= GOARCH= go build -o dist/efk-${key}${ext} ./cmd/efk\`.`);
  }

  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  return { from, to, triple: mapped.triple };
}

if (import.meta.main) {
  const copied = copySidecarForCurrentTarget();
  process.stdout.write(`Copied ${copied.from} -> ${copied.to}\n`);
}
