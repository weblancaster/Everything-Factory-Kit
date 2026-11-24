import { cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { currentTargetKey } from "./prepare-sidecar";

type CmdResult = { status: number; stdout: string; stderr: string };

type Deps = {
  cwd: string;
  home: string;
  nowIso(): string;
  pid: number;
  run(cmd: string[], cwd?: string, env?: Record<string, string>): CmdResult;
  log(line: string): void;
  exists(path: string): boolean;
  read(path: string): string;
  write(path: string, body: string, opts?: { exclusive?: boolean }): void;
  rename(from: string, to: string): void;
  mkdir(path: string): void;
  rm(path: string): void;
  cpDir(from: string, to: string): void;
  readdir(path: string): string[];
  pidAlive(pid: number): boolean;
};

export function defaultFeed(home: string): string {
  return join(home, ".efk", "updates");
}

function defaultDeps(): Deps {
  return {
    cwd: process.cwd(),
    home: process.env.HOME ?? "",
    nowIso: () => new Date().toISOString(),
    pid: process.pid,
    run(cmd, cwd, env) {
      const out = Bun.spawnSync(cmd, { cwd: cwd ?? process.cwd(), env: { ...process.env, ...(env ?? {}) }, stdout: "pipe", stderr: "pipe" });
      return { status: out.exitCode ?? 1, stdout: Buffer.from(out.stdout).toString("utf8"), stderr: Buffer.from(out.stderr).toString("utf8") };
    },
    log(line) {
      process.stdout.write(`${line}\n`);
    },
    exists: existsSync,
    read: (p) => readFileSync(p, "utf8"),
    write(p, body, opts) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body, { flag: opts?.exclusive ? "wx" : "w" });
    },
    rename: renameSync,
    mkdir(path) {
      mkdirSync(path, { recursive: true });
    },
    rm(path) {
      rmSync(path, { recursive: true, force: true });
    },
    cpDir(from, to) {
      cpSync(from, to, { recursive: true });
    },
    readdir(path) {
      return readdirSync(path);
    },
    pidAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function sha256File(path: string): string {
  const body = readFileSync(path);
  return createHash("sha256").update(body).digest("hex");
}

function runOrThrow(deps: Deps, step: string, cmd: string[], cwd?: string, env?: Record<string, string>): CmdResult {
  const out = deps.run(cmd, cwd, env);
  if (out.status !== 0) {
    deps.log(`FAILED ${step} ${out.status}`);
    throw new Error(`${step} failed`);
  }
  return out;
}

function parseLatest(body: string): { sha?: string; build_num?: number; app_path?: string } {
  try {
    return JSON.parse(body) as { sha?: string; build_num?: number; app_path?: string };
  } catch {
    return {};
  }
}

export function runPublisher(args: string[], injected?: Partial<Deps>): number {
  const deps = { ...defaultDeps(), ...injected } as Deps;
  const feed = process.env.EFK_UPDATE_FEED ?? defaultFeed(deps.home);
  const lockPath = join(feed, "publish.lock");
  const pendingPath = join(feed, "pending");
  const logPath = join(feed, "publish.log");
  const enabled = join(feed, "enabled");
  const buildRoot = join(deps.home, ".efk", "build");
  const cloneDir = join(buildRoot, "src");

  const appendLog = (line: string) => {
    deps.write(logPath, `${deps.nowIso()} ${line}\n`, { exclusive: false });
    deps.log(line);
  };

  if (args.includes("--init")) {
    deps.mkdir(feed);
    deps.write(enabled, "", { exclusive: false });
    appendLog("INIT");
    return 0;
  }

  if (!deps.exists(enabled)) {
    return 0;
  }

  deps.mkdir(feed);
  let lockOwned = false;
  try {
    deps.write(lockPath, JSON.stringify({ pid: deps.pid }), { exclusive: true });
    lockOwned = true;
  } catch {
    const lockBody = (() => {
      try {
        return JSON.parse(deps.read(lockPath)) as { pid?: number };
      } catch {
        return {};
      }
    })();
    const holder = typeof lockBody.pid === "number" ? lockBody.pid : 0;
    if (holder > 0 && deps.pidAlive(holder)) {
      deps.write(pendingPath, "pending", { exclusive: false });
      return 0;
    }
    deps.rm(lockPath);
    deps.write(lockPath, JSON.stringify({ pid: deps.pid }), { exclusive: true });
    lockOwned = true;
  }

  const cleanupLock = () => {
    if (lockOwned) deps.rm(lockPath);
  };

  const publishOnce = (): { published: boolean; sha: string } => {
    const remote = runOrThrow(deps, "git_remote", ["git", "remote", "get-url", "origin"], deps.cwd).stdout.trim();
    if (!deps.exists(cloneDir)) {
      deps.mkdir(buildRoot);
      runOrThrow(deps, "git_clone", ["git", "clone", remote, cloneDir], deps.cwd);
    }

    runOrThrow(deps, "git_fetch", ["git", "-C", cloneDir, "fetch", "origin"]);
    runOrThrow(deps, "git_checkout", ["git", "-C", cloneDir, "checkout", "--detach", "--force", "origin/main"]);
    runOrThrow(deps, "git_clean", ["git", "-C", cloneDir, "clean", "-fdx", "-e", "node_modules", "-e", "target"]);

    const sha = runOrThrow(deps, "git_sha", ["git", "-C", cloneDir, "rev-parse", "HEAD"]).stdout.trim();
    const buildNumRaw = runOrThrow(deps, "git_rev_count", ["git", "-C", cloneDir, "rev-list", "--count", "HEAD"]).stdout.trim();
    const buildNum = Number(buildNumRaw);

    const latestPath = join(feed, "latest.json");
    if (deps.exists(latestPath)) {
      const latest = parseLatest(deps.read(latestPath));
      if (latest.sha === sha) {
        appendLog(`SKIPPED_UP_TO_DATE ${sha}`);
        return { published: false, sha };
      }
    }

    const key = currentTargetKey();
    const ext = process.platform === "win32" ? ".exe" : "";
    // The efk CLI is Go; tauri:build's prepare:sidecar copies dist/efk-<GOOS>-<GOARCH> into the bundle.
    runOrThrow(deps, "build_sidecar", ["go", "build", "-trimpath", "-ldflags", "-s -w", "-o", `dist/efk-${key}${ext}`, "./cmd/efk"], cloneDir, { CGO_ENABLED: "0", GOOS: "", GOARCH: "" });

    const desktopDir = join(cloneDir, "desktop");
    runOrThrow(deps, "bun_install_desktop", ["bun", "install"], desktopDir);
    runOrThrow(deps, "tauri_build", ["bun", "run", "tauri:build"], desktopDir, {
      EFK_BUILD_SHA: sha,
      EFK_BUILD_NUM: String(buildNum),
    });

    const appSrc = join(cloneDir, "desktop", "src-tauri", "target", "release", "bundle", "macos", "EFK.app");
    const buildDir = join(feed, "builds", `${buildNum}-${sha.slice(0, 7)}`);
    const appDst = join(buildDir, "EFK.app");
    deps.rm(buildDir);
    deps.mkdir(buildDir);
    deps.cpDir(appSrc, appDst);

    const efkSha = sha256File(join(appDst, "Contents", "MacOS", "efk"));
    const latestPayload = {
      build_num: buildNum,
      sha,
      app_path: appDst,
      efk_sha256: efkSha,
      published_at: deps.nowIso(),
    };

    const tmpLatest = `${latestPath}.tmp`;
    deps.write(tmpLatest, `${JSON.stringify(latestPayload, null, 2)}\n`, { exclusive: false });
    deps.rename(tmpLatest, latestPath);

    // prune old builds
    const buildsRoot = join(feed, "builds");
    if (deps.exists(buildsRoot)) {
      const dirs = deps
        .readdir(buildsRoot)
        .filter((name) => /^\d+-[0-9a-f]{7}$/.test(name))
        .sort((a, b) => Number(b.split("-")[0]) - Number(a.split("-")[0]));
      for (const dir of dirs.slice(3)) {
        const full = join(buildsRoot, dir);
        if (join(full, "EFK.app") !== latestPayload.app_path) deps.rm(full);
      }
    }

    appendLog(`PUBLISHED ${buildNum} ${sha}`);
    return { published: true, sha };
  };

  try {
    const first = publishOnce();
    if (deps.exists(pendingPath)) {
      deps.rm(pendingPath);
      const second = publishOnce();
      if (!second.published && second.sha === first.sha) {
        // noop
      }
    }
    cleanupLock();
    return 0;
  } catch {
    cleanupLock();
    return 1;
  }
}

if (import.meta.main) {
  const code = runPublisher(process.argv.slice(2));
  process.exit(code);
}
