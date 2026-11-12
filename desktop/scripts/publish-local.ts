import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type CommandResult = { status: number; stdout: string; stderr: string };
export type Deps = {
  pid: number;
  run(cmd: string, args: string[], cwd?: string, env?: Record<string, string>): CommandResult;
  exists(path: string): boolean;
  read(path: string): string;
  write(path: string, body: string, opts?: { flag?: "wx" }): void;
  append(path: string, body: string): void;
  mkdir(path: string): void;
  rename(from: string, to: string): void;
  rm(path: string): void;
  readdir(path: string): string[];
  statMtime(path: string): number;
  copyDir(src: string, dst: string): void;
  sha256(path: string): string;
  nowIso(): string;
  isPidAlive(pid: number): boolean;
};

const realDeps: Deps = {
  pid: process.pid,
  run(cmd, args, cwd, env) {
    const proc = Bun.spawnSync([cmd, ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    return { status: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  },
  exists: existsSync,
  read: (p) => readFileSync(p, "utf8"),
  write: (p, body, opts) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, { flag: opts?.flag });
  },
  append: (p, body) => {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, body);
  },
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  rename: renameSync,
  rm: (p) => rmSync(p, { recursive: true, force: true }),
  readdir: (p) => readdirSync(p),
  statMtime: (p) => statSync(p).mtimeMs,
  copyDir: (src, dst) => {
    rmSync(dst, { recursive: true, force: true });
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  },
  sha256: (p) => createHash("sha256").update(readFileSync(p)).digest("hex"),
  nowIso: () => new Date().toISOString(),
  isPidAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
};

type Latest = { build_num: number; sha: string; app_path: string; efk_sha256: string; published_at: string };

function resolveFeed(home: string): string {
  if (process.env.EFK_UPDATE_FEED && process.env.EFK_UPDATE_FEED.trim() !== "") return process.env.EFK_UPDATE_FEED;
  return join(home, ".efk", "updates");
}

function logLine(deps: Deps, feed: string, line: string): void {
  deps.append(join(feed, "publish.log"), `${deps.nowIso()} ${line}\n`);
}

function cmdOk(deps: Deps, step: string, cmd: string, args: string[], cwd?: string, env?: Record<string, string>): CommandResult {
  const out = deps.run(cmd, args, cwd, env);
  if (out.status !== 0) throw new Error(`FAILED ${step} ${out.status}`);
  return out;
}

function readLatest(deps: Deps, feed: string): Latest | null {
  const p = join(feed, "latest.json");
  if (!deps.exists(p)) return null;
  return JSON.parse(deps.read(p)) as Latest;
}

function writeLatestAtomically(deps: Deps, feed: string, latest: Latest): void {
  const tmp = join(feed, "latest.json.tmp");
  deps.write(tmp, JSON.stringify(latest));
  deps.rename(tmp, join(feed, "latest.json"));
}

function pruneBuilds(deps: Deps, feed: string, keepDirName: string): void {
  const buildsDir = join(feed, "builds");
  if (!deps.exists(buildsDir)) return;
  const dirs = deps
    .readdir(buildsDir)
    .filter((x) => deps.exists(join(buildsDir, x, "EFK.app")))
    .map((name) => ({ name, mtime: deps.statMtime(join(buildsDir, name)) }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const row of dirs.slice(3)) {
    if (row.name === keepDirName) continue;
    deps.rm(join(buildsDir, row.name));
  }
}

function publishOnce(deps: Deps, cwd: string, feed: string): "published" | "skipped" {
  const buildSrc = join(resolve(process.env.HOME ?? homedir()), ".efk", "build", "src");
  deps.mkdir(join(resolve(process.env.HOME ?? homedir()), ".efk", "build"));

  const originUrl = cmdOk(deps, "origin", "git", ["remote", "get-url", "origin"], cwd).stdout.trim();
  if (!deps.exists(buildSrc)) cmdOk(deps, "clone", "git", ["clone", originUrl, buildSrc]);

  cmdOk(deps, "fetch", "git", ["-C", buildSrc, "fetch", "origin"]);
  cmdOk(deps, "checkout", "git", ["-C", buildSrc, "checkout", "--detach", "--force", "origin/main"]);
  cmdOk(deps, "clean", "git", ["-C", buildSrc, "clean", "-fdx", "-e", "node_modules", "-e", "target"]);

  const sha = cmdOk(deps, "sha", "git", ["-C", buildSrc, "rev-parse", "HEAD"]).stdout.trim();
  const latest = readLatest(deps, feed);
  if (latest?.sha === sha) {
    logLine(deps, feed, `SKIPPED_UP_TO_DATE ${sha}`);
    return "skipped";
  }

  const buildNum = Number.parseInt(cmdOk(deps, "build_num", "git", ["-C", buildSrc, "rev-list", "--count", "HEAD"]).stdout.trim(), 10);

  cmdOk(deps, "bun_install", "bun", ["install", "--frozen-lockfile"], buildSrc);
  const target = `${process.platform === "darwin" ? "macos" : process.platform}-${process.arch}`;
  cmdOk(deps, "sidecar", "bun", ["build", "src/cli.ts", "--compile", "--target", `bun-${target}`, "--outfile", `dist/efk-${target}`], buildSrc);
  const desktop = join(buildSrc, "desktop");
  cmdOk(deps, "desktop_install", "bun", ["install"], desktop);
  cmdOk(deps, "tauri_build", "bun", ["run", "tauri:build"], desktop, {
    EFK_BUILD_SHA: sha,
    EFK_BUILD_NUM: String(buildNum),
  });

  const appSrc = join(buildSrc, "desktop", "src-tauri", "target", "release", "bundle", "macos", "EFK.app");
  const buildDirName = `${buildNum}-${sha.slice(0, 7)}`;
  const dstApp = join(feed, "builds", buildDirName, "EFK.app");
  deps.copyDir(appSrc, dstApp);

  const efkPath = join(dstApp, "Contents", "MacOS", "efk");
  const nextLatest: Latest = {
    build_num: buildNum,
    sha,
    app_path: dstApp,
    efk_sha256: deps.sha256(efkPath),
    published_at: deps.nowIso(),
  };

  writeLatestAtomically(deps, feed, nextLatest);
  pruneBuilds(deps, feed, buildDirName);
  logLine(deps, feed, `PUBLISHED ${buildNum} ${sha}`);
  return "published";
}

function withLock(deps: Deps, feed: string, fn: () => void): void {
  const lock = join(feed, "publish.lock");
  const pending = join(feed, "pending");
  try {
    deps.write(lock, String(deps.pid), { flag: "wx" });
  } catch {
    const pid = Number.parseInt((deps.exists(lock) ? deps.read(lock) : "").trim(), 10);
    if (Number.isInteger(pid) && pid > 0 && deps.isPidAlive(pid)) {
      deps.write(pending, "");
      return;
    }
    deps.rm(lock);
    deps.write(lock, String(deps.pid), { flag: "wx" });
  }

  try {
    fn();
    if (deps.exists(pending)) {
      deps.rm(pending);
      fn();
    }
  } finally {
    if (deps.exists(lock)) deps.rm(lock);
  }
}

export function publishLocal(argv: string[], deps: Deps = realDeps, cwd = process.cwd()): number {
  const home = process.env.HOME ?? homedir();
  const feed = resolveFeed(home);
  deps.mkdir(feed);

  if (argv.includes("--init")) {
    deps.write(join(feed, "enabled"), "");
    return 0;
  }

  if (!deps.exists(join(feed, "enabled"))) return 0;

  try {
    withLock(deps, feed, () => {
      const result = publishOnce(deps, cwd, feed);
      if (result === "skipped") return;
    });
    return 0;
  } catch (err) {
    const msg = String(err);
    const match = msg.match(/^FAILED\s+(\S+)\s+(\d+)$/);
    if (match) {
      logLine(deps, feed, `FAILED ${match[1]} ${match[2]}`);
    } else {
      logLine(deps, feed, `FAILED unknown 1`);
    }
    return 1;
  }
}

if (import.meta.main) {
  process.exit(publishLocal(process.argv.slice(2)));
}
