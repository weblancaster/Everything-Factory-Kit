import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentTargetKey } from "./prepare-sidecar";
import { runPublisher } from "./publish-local";

const createdTempDirs: string[] = [];

function tempDir(name: string): string {
  const dir = join(process.env.TMPDIR ?? "/tmp", `efk-publish-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  createdTempDirs.push(dir);
  return dir;
}

// Remove every dir tempDir() made, whether the test passed or threw.
const removedTempDirs: string[] = [];
afterEach(() => {
  for (const dir of createdTempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    removedTempDirs.push(dir);
  }
});

type FakeState = {
  sha: string;
  buildNum: number;
  alivePids: Set<number>;
  calls: Array<{ cmd: string[]; cwd?: string; env?: Record<string, string> }>;
  writes: string[];
  failStep?: string;
};

function makeInjected(root: string, state: FakeState) {
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const feed = join(home, ".efk", "updates");

  const run = (cmd: string[], cwd?: string, env?: Record<string, string>) => {
    state.calls.push({ cmd, cwd, env });
    const joined = cmd.join(" ");
    if (state.failStep && joined.includes(state.failStep)) return { status: 7, stdout: "", stderr: "fail" };
    if (joined === "git remote get-url origin") return { status: 0, stdout: "git@example.com:repo.git\n", stderr: "" };
    if (joined.includes("rev-parse HEAD")) return { status: 0, stdout: `${state.sha}\n`, stderr: "" };
    if (joined.includes("rev-list --count HEAD")) return { status: 0, stdout: `${state.buildNum}\n`, stderr: "" };
    if (joined.includes("bun run tauri:build")) {
      const cloneDir = join(home, ".efk", "build", "src");
      const app = join(cloneDir, "desktop", "src-tauri", "target", "release", "bundle", "macos", "EFK.app", "Contents", "MacOS");
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, "efk"), `efk-${state.sha}`);
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  return {
    home,
    repo,
    feed,
    injected: {
      cwd: repo,
      home,
      pid: 4242,
      nowIso: () => "2025-01-01T00:00:00.000Z",
      run,
      log: () => {},
      exists: existsSync,
      read: (p: string) => readFileSync(p, "utf8"),
      write: (p: string, body: string, opts?: { exclusive?: boolean }) => {
        mkdirSync(dirname(p), { recursive: true });
        state.writes.push(p);
        writeFileSync(p, body, { flag: opts?.exclusive ? "wx" : "w" });
      },
      rename: (a: string, b: string) => {
        state.writes.push(b);
        mkdirSync(dirname(b), { recursive: true });
        renameSync(a, b);
      },
      mkdir: (p: string) => mkdirSync(p, { recursive: true }),
      rm: (p: string) => rmSync(p, { recursive: true, force: true }),
      cpDir: (from: string, to: string) => cpSync(from, to, { recursive: true }),
      readdir: (p: string) => readdirSync(p),
      pidAlive: (pid: number) => state.alivePids.has(pid),
    },
  };
}

test("AC-9: publisher skips without enabled marker and skips up-to-date sha", () => {
  const root = tempDir("ac9-skip");
  const state: FakeState = { sha: "a".repeat(40), buildNum: 101, alivePids: new Set(), calls: [], writes: [] };
  const { home, feed, injected } = makeInjected(root, state);
  process.env.HOME = home;
  process.env.EFK_UPDATE_FEED = feed;

  const codeNoEnabled = runPublisher([], injected as any);
  expect(codeNoEnabled).toBe(0);
  expect(existsSync(join(feed, "latest.json"))).toBe(false);

  runPublisher(["--init"], injected as any);
  writeFileSync(
    join(feed, "latest.json"),
    JSON.stringify({ build_num: 101, sha: state.sha, app_path: "/tmp/old.app", efk_sha256: "0".repeat(64), published_at: "x" }),
  );
  const codeSkip = runPublisher([], injected as any);
  expect(codeSkip).toBe(0);
  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain("SKIPPED_UP_TO_DATE");
});

test("AC-9: successful publish writes EFK.app and latest.json, failures preserve previous latest", () => {
  const root = tempDir("ac9-publish");
  const state: FakeState = { sha: "b".repeat(40), buildNum: 202, alivePids: new Set(), calls: [], writes: [] };
  const { home, feed, injected } = makeInjected(root, state);
  process.env.HOME = home;
  process.env.EFK_UPDATE_FEED = feed;

  runPublisher(["--init"], injected as any);
  writeFileSync(
    join(feed, "latest.json"),
    JSON.stringify({ build_num: 100, sha: "c".repeat(40), app_path: "/tmp/old.app", efk_sha256: "0".repeat(64), published_at: "x" }),
  );

  const ok = runPublisher([], injected as any);
  expect(ok).toBe(0);
  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(latest.build_num).toBe(202);
  expect(latest.sha).toBe(state.sha);
  expect(latest.app_path).toContain("builds/202-");
  expect(existsSync(join(latest.app_path, "Contents", "MacOS", "efk"))).toBe(true);

  const before = readFileSync(join(feed, "latest.json"), "utf8");
  state.sha = "d".repeat(40);
  state.buildNum = 303;
  state.failStep = "bun run tauri:build";
  const bad = runPublisher([], injected as any);
  expect(bad).toBe(1);
  const after = readFileSync(join(feed, "latest.json"), "utf8");
  expect(after).toBe(before);
});

test("AC-10: lock live pid writes pending, dead lock is taken over, pending triggers second publish, and prune keeps newest 3", () => {
  const root = tempDir("ac10-lock");
  const state: FakeState = { sha: "e".repeat(40), buildNum: 1, alivePids: new Set([999]), calls: [], writes: [] };
  const { home, feed, injected } = makeInjected(root, state);
  process.env.HOME = home;
  process.env.EFK_UPDATE_FEED = feed;
  runPublisher(["--init"], injected as any);

  writeFileSync(join(feed, "publish.lock"), JSON.stringify({ pid: 999 }));
  const codePending = runPublisher([], injected as any);
  expect(codePending).toBe(0);
  expect(readFileSync(join(feed, "pending"), "utf8")).toBe("pending");

  state.alivePids.delete(999);
  const codeTake = runPublisher([], injected as any);
  expect(codeTake).toBe(0);
  expect(existsSync(join(feed, "publish.lock"))).toBe(false);

  writeFileSync(join(feed, "pending"), "pending");
  state.sha = "f".repeat(40);
  state.buildNum = 2;
  const codeRepublish = runPublisher([], injected as any);
  expect(codeRepublish).toBe(0);
  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(latest.sha).toBe(state.sha);

  state.sha = "1".repeat(40); state.buildNum = 10; runPublisher([], injected as any);
  state.sha = "2".repeat(40); state.buildNum = 11; runPublisher([], injected as any);
  state.sha = "3".repeat(40); state.buildNum = 12; runPublisher([], injected as any);
  state.sha = "4".repeat(40); state.buildNum = 13; runPublisher([], injected as any);

  const builds = readdirSync(join(feed, "builds")).filter((x: string) => /\d+-[0-9a-f]{7}/.test(x));
  expect(builds.length).toBeLessThanOrEqual(3);
});

test("AC-11: publisher writes only under ~/.efk and uses expected git command cwd", () => {
  const root = tempDir("ac11");
  const state: FakeState = { sha: "9".repeat(40), buildNum: 909, alivePids: new Set(), calls: [], writes: [] };
  const { home, feed, repo, injected } = makeInjected(root, state);
  process.env.HOME = home;
  process.env.EFK_UPDATE_FEED = feed;
  runPublisher(["--init"], injected as any);
  runPublisher([], injected as any);

  for (const p of state.writes) {
    expect(p.startsWith(join(home, ".efk"))).toBe(true);
  }
  const remoteCall = state.calls.find((c) => c.cmd.join(" ") === "git remote get-url origin");
  expect(remoteCall?.cwd).toBe(repo);
  expect(state.calls.some((c) => c.cmd.join(" ").includes(`git -C ${join(home, ".efk", "build", "src")} fetch origin`))).toBe(true);
});

test("sidecar is the Go efk built for the host, not the removed Bun CLI", () => {
  const root = tempDir("go-sidecar");
  const state: FakeState = { sha: "f".repeat(40), buildNum: 404, alivePids: new Set(), calls: [], writes: [] };
  const { home, feed, injected } = makeInjected(root, state);
  process.env.HOME = home;
  process.env.EFK_UPDATE_FEED = feed;
  runPublisher(["--init"], injected as any);
  expect(runPublisher([], injected as any)).toBe(0);
  const cmds = state.calls.map((c) => c.cmd.join(" "));
  expect(cmds.some((c) => c.includes("src/cli.ts"))).toBe(false);
  expect(cmds.some((c) => c.includes("install --frozen-lockfile") && !c.includes("desktop"))).toBe(false);
  const go = state.calls.find((c) => c.cmd[0] === "go" && c.cmd[1] === "build")!;
  expect(go.cmd).toContain("./cmd/efk");
  expect(go.cmd.join(" ")).toContain(`dist/efk-${currentTargetKey()}`);
  expect(go.env).toMatchObject({ CGO_ENABLED: "0", GOOS: "", GOARCH: "" });
  const order = cmds.findIndex((c) => c.startsWith("go build")) < cmds.findIndex((c) => c.includes("tauri:build"));
  expect(order).toBe(true);
});

test("temp dirs from earlier tests are removed", () => {
  expect(removedTempDirs.length).toBeGreaterThan(0);
  expect(removedTempDirs.filter((d) => existsSync(d))).toEqual([]);
});
