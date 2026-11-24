import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Keyed by Go's <GOOS>-<GOARCH>: the suffix of dist/efk-<key> that the Makefile, README and post-merge hook build.
export const TARGET_TRIPLES: Record<string, { triple: string; exe: boolean }> = {
  "darwin-arm64": { triple: "aarch64-apple-darwin", exe: false },
  "darwin-amd64": { triple: "x86_64-apple-darwin", exe: false },
  "linux-amd64": { triple: "x86_64-unknown-linux-gnu", exe: false },
  "linux-arm64": { triple: "aarch64-unknown-linux-gnu", exe: false },
  "windows-amd64": { triple: "x86_64-pc-windows-msvc", exe: true },
};

function repoRoot(): string {
  return resolve(import.meta.dir, "..", "..");
}

/**
 * Go's `<GOOS>-<GOARCH>` key for a Node platform/arch, the suffix of dist/efk-<key>. Only win32 and x64 are named
 * differently in Go; any other platform or arch passes through unchanged, so TARGET_TRIPLES has no entry for it.
 */
export function currentTargetKey(platform = process.platform, arch = process.arch): string {
  const goos = platform === "win32" ? "windows" : platform;
  const goarch = arch === "x64" ? "amd64" : arch;
  return `${goos}-${goarch}`;
}

/** argv/env that builds dist/efk-<key> from the current source, so the bundled sidecar is never stale. */
export function sidecarBuildCommand(key: string, ext: string): { cmd: string[]; env: Record<string, string> } {
  return {
    cmd: ["go", "build", "-trimpath", "-ldflags", "-s -w", "-o", `dist/efk-${key}${ext}`, "./cmd/efk"],
    env: { CGO_ENABLED: "0", GOOS: "", GOARCH: "" },
  };
}

function buildSidecar(root: string, key: string, ext: string): void {
  const { cmd, env } = sidecarBuildCommand(key, ext);
  const [bin, ...args] = cmd;
  const res = spawnSync(bin ?? "go", args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
  if (res.error || res.status !== 0) {
    throw new Error(`Sidecar build failed (${cmd.join(" ")}): ${res.error?.message ?? `exit ${res.status}`}`);
  }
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
  if (process.env.EFK_SKIP_SIDECAR_BUILD !== "1") {
    buildSidecar(root, key, ext);
  }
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
