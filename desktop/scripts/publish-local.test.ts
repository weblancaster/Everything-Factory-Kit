import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { publishLocal, type Deps, type CommandResult } from "./publish-local";

type RunEntry = { cmd: string; args: string[]; cwd?: string; env?: Record<string, string> };

function temp(): string {
  return mkdtempSync(join(tmpdir(), "efk-publish-"));
}

function makeDeps(
  root: string,
  opts?: {
    failStep?: string;
    livePids?: Set<number>;
    shas?: string[];
    buildNums?: number[];
    onWrite?: (path: string, body: string, opts?: { flag?: "wx" }) => void;
  },
): Deps & { writes: string[]; runs: RunEntry[] } {
  const writes: string[] = [];
  const runs: RunEntry[] = [];
  let shaIndex = 0;
  let buildNumIndex = 0;
  const shas = opts?.shas ?? ["a".repeat(40)];
  const buildNums = opts?.buildNums ?? [42];

  const deps: Deps & { writes: string[]; runs: RunEntry[] } = {
    writes,
    runs,
    pid: 999,
    run(cmd, args, cwd, env): CommandResult {
      runs.push({ cmd, args: [...args], cwd, env });
      const key = `${cmd} ${args.join(" ")}`;
      if (opts?.failStep && key.includes(opts.failStep)) return { status: 2, stdout: "", stderr: "bad" };
      if (cmd === "git" && args.join(" ") === "remote get-url origin") return { status: 0, stdout: "https://example/repo.git\n", stderr: "" };
      if (cmd === "git" && args[0] === "clone") {
        mkdirSync(args[2]!, { recursive: true });
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "git" && args.join(" ").includes("rev-parse HEAD")) {
        const sha = shas[Math.min(shaIndex, shas.length - 1)];
        shaIndex += 1;
        return { status: 0, stdout: `${sha}\n`, stderr: "" };
      }
      if (cmd === "git" && args.join(" ").includes("rev-list --count HEAD")) {
        const buildNum = buildNums[Math.min(buildNumIndex, buildNums.length - 1)];
        buildNumIndex += 1;
        return { status: 0, stdout: `${buildNum}\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    exists: existsSync,
    read: (p) => readFileSync(p, "utf8"),
    write: (p, body, writeOpts) => {
      opts?.onWrite?.(p, body, writeOpts);
      mkdirSync(dirname(p), { recursive: true });
      if (writeOpts?.flag === "wx" && existsSync(p)) throw new Error("EEXIST");
      writeFileSync(p, body);
      writes.push(p);
    },
    append: (p, body) => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body, { flag: "a" });
      writes.push(p);
    },
    mkdir: (p) => mkdirSync(p, { recursive: true }),
    rename: (from, to) => {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(from));
      try {
        unlinkSync(from);
      } catch {}
      writes.push(to);
    },
    rm: (p) => rmSync(p, { recursive: true, force: true }),
    readdir: (p) => readdirSync(p),
    statMtime: (p) => {
      const buildNum = Number.parseInt(basename(p).split("-")[0] ?? "0", 10);
      return Number.isFinite(buildNum) ? buildNum : 0;
    },
    copyDir: (_src, dst) => {
      mkdirSync(join(dst, "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(dst, "Contents", "MacOS", "efk"), "bin");
      writes.push(dst);
    },
    sha256: () => "f".repeat(64),
    nowIso: () => "2025-01-01T00:00:00.000Z",
    isPidAlive: (pid) => opts?.livePids?.has(pid) ?? false,
  };

  return deps;
}

test("AC-9: no enabled marker exits 0 and writes nothing", () => {
  const root = temp();
  process.env.HOME = root;
  delete process.env.EFK_UPDATE_FEED;

  const deps = makeDeps(root);
  const code = publishLocal([], deps, root);

  expect(code).toBe(0);
  expect(deps.runs.length).toBe(0);
});

test("AC-9: success writes build + latest, then skips when up-to-date", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  expect(publishLocal([], deps, root)).toBe(0);

  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(latest.build_num).toBe(42);
  expect(latest.sha).toBe("a".repeat(40));
  expect(latest.efk_sha256).toBe("f".repeat(64));
  expect(latest.app_path).toContain("builds/42-aaaaaaa/EFK.app");

  expect(publishLocal([], deps, root)).toBe(0);
  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain("SKIPPED_UP_TO_DATE");
});

test("AC-9: failing build logs FAILED and keeps latest.json unchanged", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  expect(publishLocal([], deps, root)).toBe(0);
  const before = readFileSync(join(feed, "latest.json"), "utf8");

  const deps2 = makeDeps(root, { shas: ["b".repeat(40)], failStep: "tauri:build" });
  expect(publishLocal([], deps2, root)).toBe(1);

  const after = readFileSync(join(feed, "latest.json"), "utf8");
  expect(after).toBe(before);
  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain("FAILED");
});

test("AC-10: live-pid lock writes pending and exits without building", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  writeFileSync(join(feed, "publish.lock"), "123");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root, { livePids: new Set([123]) });
  expect(publishLocal([], deps, root)).toBe(0);

  expect(existsSync(join(feed, "pending"))).toBeTrue();
  expect(deps.runs.length).toBe(0);
});

test("AC-10: dead-pid lock is taken over and publish proceeds", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  writeFileSync(join(feed, "publish.lock"), "321");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  expect(publishLocal([], deps, root)).toBe(0);

  expect(existsSync(join(feed, "latest.json"))).toBeTrue();
  expect(existsSync(join(feed, "publish.lock"))).toBeFalse();
});

test("AC-10: exclusive-create race does not build when lock appears before wx create", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  let injected = false;
  const deps = makeDeps(root, {
    livePids: new Set([777]),
    onWrite(path, body, writeOpts) {
      if (injected) return;
      if (path === join(feed, "publish.lock") && writeOpts?.flag === "wx") {
        injected = true;
        writeFileSync(path, "777");
        throw new Error("EEXIST");
      }
    },
  });

  expect(publishLocal([], deps, root)).toBe(0);
  expect(existsSync(join(feed, "pending"))).toBeTrue();
  expect(deps.runs.length).toBe(0);
});

test("AC-10: pending triggers same-process republish when origin/main moved", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  writeFileSync(join(feed, "pending"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root, {
    shas: ["a".repeat(40), "b".repeat(40)],
    buildNums: [41, 42],
  });

  expect(publishLocal([], deps, root)).toBe(0);

  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(latest.sha).toBe("b".repeat(40));
  expect(existsSync(join(feed, "pending"))).toBeFalse();

  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain(`PUBLISHED 41 ${"a".repeat(40)}`);
  expect(log).toContain(`PUBLISHED 42 ${"b".repeat(40)}`);
});

test("AC-10: successive publishes reuse one clone and prune to newest 3 while latest survives", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root, {
    shas: ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)],
    buildNums: [1, 2, 3, 4],
  });

  expect(publishLocal([], deps, root)).toBe(0);
  expect(publishLocal([], deps, root)).toBe(0);
  expect(publishLocal([], deps, root)).toBe(0);
  expect(publishLocal([], deps, root)).toBe(0);

  const buildSrc = join(root, ".efk", "build", "src");
  const cloneCalls = deps.runs.filter((x) => x.cmd === "git" && x.args[0] === "clone");
  const fetchCalls = deps.runs.filter((x) => x.cmd === "git" && x.args[0] === "-C" && x.args[1] === buildSrc && x.args[2] === "fetch");
  const checkoutCalls = deps.runs.filter((x) => x.cmd === "git" && x.args[0] === "-C" && x.args[1] === buildSrc && x.args[2] === "checkout");
  const cleanCalls = deps.runs.filter((x) => x.cmd === "git" && x.args[0] === "-C" && x.args[1] === buildSrc && x.args[2] === "clean");

  expect(cloneCalls.length).toBe(1);
  expect(fetchCalls.length).toBe(4);
  expect(checkoutCalls.length).toBe(4);
  expect(cleanCalls.length).toBe(4);

  const dirs = readdirSync(join(feed, "builds")).sort();
  expect(dirs.length).toBe(3);
  expect(dirs).toEqual(["2-bbbbbbb", "3-ccccccc", "4-ddddddd"]);

  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(existsSync(join(feed, "builds", `${latest.build_num}-${String(latest.sha).slice(0, 7)}`))).toBeTrue();
});

test("AC-11: writes stay under HOME/.efk and git command cwd usage is constrained", () => {
  const root = temp();
  const invokingRepo = join(root, "repo");
  mkdirSync(invokingRepo, { recursive: true });
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  expect(publishLocal([], deps, invokingRepo)).toBe(0);

  const efkRoot = join(root, ".efk") + "/";
  for (const written of deps.writes) {
    expect((written + "/").startsWith(efkRoot)).toBeTrue();
  }

  const buildSrc = join(root, ".efk", "build", "src");
  const gitRuns = deps.runs.filter((x) => x.cmd === "git");

  for (const run of gitRuns) {
    const argText = run.args.join(" ");
    const isRemote = argText === "remote get-url origin";
    if (isRemote) {
      expect(run.cwd).toBe(invokingRepo);
      continue;
    }

    expect(run.cwd).toBeUndefined();

    if (run.args[0] === "clone") {
      expect(run.args).toEqual(["clone", "https://example/repo.git", buildSrc]);
      continue;
    }

    expect(run.args[0]).toBe("-C");
    expect(run.args[1]).toBe(buildSrc);
  }

  const unexpectedRepoCwdGit = gitRuns.filter((x) => x.cwd === invokingRepo && x.args.join(" ") !== "remote get-url origin");
  expect(unexpectedRepoCwdGit.length).toBe(0);
});
