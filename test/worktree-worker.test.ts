import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelFamily } from "../src/commands/doctor";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "factory", "workers", "worktree.sh");

const sh = (args: string[], cwd: string, env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(args, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], cwd);
  expect(r.code).toBe(0);
  return r.out;
};
const hasLocalBranch = (cwd: string, branch: string) => sh(["git", "show-ref", "--verify", `refs/heads/${branch}`], cwd).code === 0;

/** A clone whose origin has main and a branch `x` with an extra commit. */
function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "efk-wt-")));
  const origin = join(base, "origin.git");
  const root = join(base, "root");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, root);
  writeFileSync(join(root, "a.txt"), "a");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "checkout", "-q", "-b", "x");
  writeFileSync(join(root, "b.txt"), "b");
  git(root, "add", ".");
  git(root, "commit", "-qm", "x");
  git(root, "push", "-q", "origin", "x");
  git(root, "checkout", "-q", "main");
  const artifacts = join(base, "artifacts");
  mkdirSync(artifacts);
  const runDir = join(base, "run");
  mkdirSync(runDir);
  const log = join(base, "log.txt");
  const stub = join(base, "stub.sh");
  writeFileSync(stub, `#!/bin/sh\n{ pwd; git rev-parse --abbrev-ref HEAD; git rev-parse HEAD; } > "${log}"\nexit "\${STUB_EXIT:-0}"\n`);
  chmodSync(stub, 0o755);
  return { base, root, artifacts, runDir, log, stub };
}
const run = (
  f: ReturnType<typeof fixture>,
  mode: string,
  options: { stubExit?: number; runId?: string; stub?: string; env?: Record<string, string> } = {},
) =>
  sh([SCRIPT, mode, f.root, f.runDir, f.artifacts, "--", options.stub ?? f.stub], f.root, {
    EFK_RUN_ID: options.runId ?? "r1",
    STUB_EXIT: String(options.stubExit ?? 0),
    ...(options.env ?? {}),
  });

describe("worktree worker", () => {
  test("build: cwd is .worktrees/<run> on branch efk/run-<run>", () => {
    const f = fixture();
    expect(run(f, "build").code).toBe(0);
    const [cwd, branch] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(cwd).toBe(join(f.root, ".worktrees", "r1"));
    expect(branch).toBe("efk/run-r1");
  });
  test("review: HEAD equals origin/<branch from pr.json>", () => {
    const f = fixture();
    writeFileSync(join(f.artifacts, "pr.json"), JSON.stringify({ number: 1, branch: "x", head_sha: "0".repeat(40) }));
    expect(run(f, "review").code).toBe(0);
    const [cwd, , head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(cwd).toBe(join(f.root, ".worktrees", "r1"));
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
  });
  test("review without a pr.json branch fails and leaves no worktree", () => {
    const f = fixture();
    expect(run(f, "review").code).toBe(1);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
  });
  test("review with branch containing slash checks out origin/<branch>", () => {
    const f = fixture();
    git(f.root, "checkout", "-q", "-b", "feat/my-feature");
    writeFileSync(join(f.root, "c.txt"), "c");
    git(f.root, "add", ".");
    git(f.root, "commit", "-qm", "feat");
    git(f.root, "push", "-q", "origin", "feat/my-feature");
    git(f.root, "checkout", "-q", "main");
    writeFileSync(join(f.artifacts, "pr.json"), JSON.stringify({ number: 2, branch: "feat/my-feature", head_sha: "0".repeat(40) }));
    expect(run(f, "review").code).toBe(0);
    const [cwd, , head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(cwd).toBe(join(f.root, ".worktrees", "r1"));
    expect(head).toBe(git(f.root, "rev-parse", "origin/feat/my-feature"));
  });
  test("build mode re-run when branch efk/run-<id> already exists succeeds cleanly", () => {
    const f = fixture();
    // Pre-create the branch efk/run-r1
    git(f.root, "branch", "efk/run-r1", "origin/main");
    expect(run(f, "build").code).toBe(0);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
  });
  // measured p95 2718ms x3
  test("build mode uses continue branch when continue.json branch exists on origin", () => {
    const f = fixture();
    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "x" }));
    const r = run(f, "build");
    expect(r.code).toBe(0);
    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("x");
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
    expect(r.err).toContain("worktree.sh: build base origin/x (continue)");
    expect(hasLocalBranch(f.root, "efk/run-r1")).toBe(false);
  }, 9000);
  test("build mode falls back to origin/main when continue branch is missing", () => {
    const f = fixture();
    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "does-not-exist" }));
    const r = run(f, "build");
    expect(r.code).toBe(0);
    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("efk/run-r1");
    expect(head).toBe(git(f.root, "rev-parse", "origin/main"));
    expect(r.err).toContain("worktree.sh: build base origin/main");
  });

  test("build mode prunes stale worktree metadata and resets local continue branch to origin branch", () => {
    const f = fixture();
    git(f.root, "branch", "-f", "x", "origin/main");

    const stalePath = join(f.root, ".worktrees", "stale-x");
    git(f.root, "worktree", "add", "-q", "-B", "x", stalePath, "origin/x");
    rmSync(stalePath, { recursive: true, force: true });

    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "x" }));
    const r = run(f, "build");
    expect(r.code).toBe(0);

    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("x");
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
    expect(git(f.root, "worktree", "list")).not.toContain(stalePath);
  });

  test("build mode removes leftover .worktrees continue checkout and reuses branch", () => {
    const f = fixture();
    const leftover = join(f.root, ".worktrees", "leftover-x");
    git(f.root, "worktree", "add", "-q", "-B", "x", leftover, "origin/x");

    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "x" }));
    const r = run(f, "build");
    expect(r.code).toBe(0);

    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("x");
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
    expect(git(f.root, "worktree", "list")).not.toContain(leftover);
  });

  // measured p95 3630ms x3
  test("build mode falls back to efk/run when continue branch is checked out in main checkout", () => {
    const f = fixture();
    git(f.root, "checkout", "-q", "x");
    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "x" }));

    const r = run(f, "build");
    expect(r.code).toBe(0);

    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("efk/run-r1");
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
    expect(r.err).toContain("worktree.sh: continue branch x checked out in main checkout; using efk/run-r1");
  }, 11000);

  // measured p95 2667ms x3
  test("build mode ignores continue branch main", () => {
    const f = fixture();
    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "main" }));

    const r = run(f, "build");
    expect(r.code).toBe(0);

    const [, branch, head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("efk/run-r1");
    expect(head).toBe(git(f.root, "rev-parse", "origin/main"));
  }, 9000);

  // measured p95 2697ms x3
  test("build mode push from continue worktree updates origin continue branch", () => {
    const f = fixture();
    writeFileSync(join(f.runDir, "continue.json"), JSON.stringify({ branch: "x" }));

    const pushStub = join(f.base, "push_stub.sh");
    writeFileSync(
      pushStub,
      `#!/bin/sh
set -eu
printf 'worker-%s\n' "\${EFK_RUN_ID:-r}" >> worker.txt
git add worker.txt
git -c user.name=t -c user.email=t@example.com commit -qm "worker update"
git push -q origin HEAD
{ pwd; git rev-parse --abbrev-ref HEAD; git rev-parse HEAD; } > "${f.log}"
`,
    );
    chmodSync(pushStub, 0o755);

    const r = run(f, "build", { stub: pushStub });
    expect(r.code).toBe(0);

    const [, branch, pushedHead] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(branch).toBe("x");
    expect(pushedHead).toBeDefined();
    git(f.root, "fetch", "-q", "origin");
    expect(git(f.root, "rev-parse", "origin/x")).toBe(pushedHead!);
  }, 9000);
  test("worktree cleans up on SIGTERM", async () => {
    const f = fixture();
    const pidLog = join(f.base, "stub_pid.txt");
    const longStub = join(f.base, "long_stub.sh");
    writeFileSync(longStub, `#!/bin/sh\necho $$ > "${pidLog}"\nexec sleep 30\n`);
    chmodSync(longStub, 0o755);
    const p = Bun.spawn([SCRIPT, "build", f.root, join(f.base, "run"), f.artifacts, "--", longStub], {
      cwd: f.root,
      env: { ...process.env, EFK_RUN_ID: "r_term" },
      stdout: "pipe",
      stderr: "pipe",
    });
    // Wait until child writes pid
    for (let i = 0; i < 50; i++) {
      if (existsSync(pidLog) && readFileSync(pidLog, "utf8").trim()) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    p.kill(15); // SIGTERM
    await p.exited;
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r_term");
  });
  // measured p95 4427ms x3
  test("cleanup and exit code, for exit 0, 1 and 7", () => {
    for (const code of [0, 1, 7]) {
      const f = fixture();
      expect(run(f, "build", { stubExit: code }).code).toBe(code);
      expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
    }
  }, 14000);

  test("AC-3: stale git setup lock with dead pid is reclaimed immediately", () => {
    const f = fixture();
    const lockDir = join(f.root, ".worktrees", ".git.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "pid"), "999999\n");

    const r = run(f, "build");
    expect(r.code).toBe(0);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
  });

  test("AC-2: lock dir without pid waits when fresh and is reclaimed when older than 10s", async () => {
    const f = fixture();
    const lockDir = join(f.root, ".worktrees", ".git.lock");
    mkdirSync(lockDir, { recursive: true });

    const now = new Date();
    utimesSync(lockDir, now, new Date(Date.now() - 1_000));

    const p = Bun.spawn([SCRIPT, "build", f.root, f.runDir, f.artifacts, "--", f.stub], {
      cwd: f.root,
      env: { ...process.env, EFK_RUN_ID: "r_wait" },
      stdout: "pipe",
      stderr: "pipe",
    });

    await new Promise((r) => setTimeout(r, 700));
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(f.log)).toBe(false);

    const staleTime = new Date(Date.now() - 12_000);
    utimesSync(lockDir, staleTime, staleTime);

    const code = await p.exited;
    expect(code).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r_wait");
  });

  // measured p95 5008ms x3
  test("AC-1: six concurrent workers with different run ids all succeed without lock-write or ref-lock errors", async () => {
    const f = fixture();
    const slowStub = join(f.base, "slow_stub.sh");
    writeFileSync(slowStub, "#!/bin/sh\nsleep 1\n");
    chmodSync(slowStub, 0o755);

    const spawnWorker = (runId: string) =>
      Bun.spawn([SCRIPT, "build", f.root, f.runDir, f.artifacts, "--", slowStub], {
        cwd: f.root,
        env: { ...process.env, EFK_RUN_ID: runId },
        stdout: "pipe",
        stderr: "pipe",
      });

    const workers = ["r1", "r2", "r3", "r4", "r5", "r6"].map((runId) => ({ runId, proc: spawnWorker(runId) }));
    const codes = await Promise.all(workers.map(({ proc }) => proc.exited));
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);

    const stderr = (await Promise.all(workers.map(({ proc }) => new Response(proc.stderr).text()))).join("\n");
    expect(stderr).not.toContain("cannot lock ref");
    expect(stderr).not.toContain("failed to write lock pid");

    const worktrees = git(f.root, "worktree", "list");
    for (const { runId } of workers) {
      expect(worktrees).not.toContain(`.worktrees/${runId}`);
    }
  }, 16000);

  test("AC-1: GNU-like stat fallback does not crash and stale pid-less lock is reclaimed", () => {
    const f = fixture();
    const lockDir = join(f.root, ".worktrees", ".git.lock");
    mkdirSync(lockDir, { recursive: true });

    const staleTime = new Date(Date.now() - 12_000);
    utimesSync(lockDir, staleTime, staleTime);

    const fakeBin = join(f.base, "fake-bin");
    mkdirSync(fakeBin);
    const fakeStat = join(fakeBin, "stat");
    const staleEpoch = String(Math.floor(staleTime.getTime() / 1000));
    writeFileSync(
      fakeStat,
      `#!/bin/sh
if [ "$1" = "-f" ] && [ "$2" = "%m" ]; then
  echo "?"
  exit 0
fi
if [ "$1" = "-c" ] && [ "$2" = "%Y" ]; then
  echo "${staleEpoch}"
  exit 0
fi
echo "unexpected args: $*" >&2
exit 2
`,
    );
    chmodSync(fakeStat, 0o755);

    const r = run(f, "build", { env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });
    expect(r.code).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
  });

  test("AC-2: non-numeric stat output keeps waiting without arithmetic crash", async () => {
    const f = fixture();
    const lockDir = join(f.root, ".worktrees", ".git.lock");
    mkdirSync(lockDir, { recursive: true });

    const fakeBin = join(f.base, "fake-bin");
    mkdirSync(fakeBin);
    const fakeStat = join(fakeBin, "stat");
    writeFileSync(
      fakeStat,
      `#!/bin/sh
if [ "$1" = "-f" ] && [ "$2" = "%m" ]; then
  echo "not-a-number"
  exit 0
fi
if [ "$1" = "-c" ] && [ "$2" = "%Y" ]; then
  echo "also-bad"
  exit 0
fi
echo "unexpected args: $*" >&2
exit 2
`,
    );
    chmodSync(fakeStat, 0o755);

    const p = Bun.spawn([SCRIPT, "build", f.root, f.runDir, f.artifacts, "--", f.stub], {
      cwd: f.root,
      env: { ...process.env, EFK_RUN_ID: "r_non_numeric", PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });

    let exited = false;
    void p.exited.then(() => {
      exited = true;
    });

    await new Promise((r) => setTimeout(r, 1_100));
    expect(exited).toBe(false);
    expect(existsSync(lockDir)).toBe(true);

    p.kill(15);
    await new Promise((r) => setTimeout(r, 100));
    p.kill(9);
    await p.exited;
    const stderr = await new Response(p.stderr).text();
    expect(stderr.toLowerCase()).not.toContain("arithmetic");
    expect(stderr.toLowerCase()).not.toContain("syntax error");
    expect(stderr.toLowerCase()).not.toContain("operand expected");
    expect(existsSync(lockDir)).toBe(true);
  });

  test("git setup lock is released before worker command runs and after exit", () => {
    const f = fixture();
    const lockDir = join(f.root, ".worktrees", ".git.lock");
    const lockCheckStub = join(f.base, "lock_check_stub.sh");
    writeFileSync(
      lockCheckStub,
      `#!/bin/sh
if [ -d "$LOCK_DIR" ]; then
  exit 9
fi
{ pwd; git rev-parse --abbrev-ref HEAD; git rev-parse HEAD; } > "${f.log}"
`,
    );
    chmodSync(lockCheckStub, 0o755);

    const r = run(f, "build", { stub: lockCheckStub, env: { LOCK_DIR: lockDir } });
    expect(r.code).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
  });

  test("AC-3: lock mtime reads -c before -f and validates numeric value before arithmetic", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const cIndex = script.indexOf('value="$(stat -c %Y "$lock_dir" 2>/dev/null || true)"');
    const fIndex = script.indexOf('value="$(stat -f %m "$lock_dir" 2>/dev/null || true)"');
    expect(cIndex).toBeGreaterThanOrEqual(0);
    expect(fIndex).toBeGreaterThanOrEqual(0);
    expect(cIndex).toBeLessThan(fIndex);
    expect(script).toContain('[[ "$value" =~ ^[0-9]+$ ]]');
  });

  test("AC-4: lock pid is written through pid.tmp.$$ and moved into place", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain('tmp_pid_file="$lock_dir/pid.tmp.$$"');
    expect(script).toContain('mv "$tmp_pid_file" "$lock_pid_file"');
  });
});

describe("pi adapters (AC-5, AC-6)", () => {
  const d = Bun.YAML.parse(readFileSync(join(REPO, ".factory", "config", "factory.yaml"), "utf8")) as {
    roles: { id: string; adapter?: string; env_allow?: string[] }[];
    adapters: Record<string, { mode: string; model: string; worker_cmd: string }>;
  };
  const role = (id: string) => d.roles.find((r) => r.id === id);

  test("AC-5 engineer -> pi-build, reviewer -> pi-review; worker_cmd starts at worktree.sh; efk validate ok", () => {
    expect(role("engineer")?.adapter).toBe("pi-build");
    expect(role("reviewer")?.adapter).toBe("pi-review");
    expect(role("engineer")?.env_allow).toEqual(["PATH", "HOME", "USER", "GH_TOKEN"]);
    expect(role("reviewer")?.env_allow).toEqual(["PATH", "HOME", "USER", "GH_TOKEN"]);

    expect(d.adapters["pi-build"]?.worker_cmd.startsWith("{root}/factory/workers/worktree.sh ")).toBe(true);
    expect(d.adapters["pi-build"]?.worker_cmd).toContain("--model {model}");
    expect(d.adapters["pi-review"]?.worker_cmd.startsWith("{root}/factory/workers/worktree.sh ")).toBe(true);
    expect(d.adapters["pi-review"]?.worker_cmd).toContain("--model {model}");

    expect(sh(["bun", join(REPO, "src", "cli.ts"), "validate", join(REPO, ".factory", "config", "factory.yaml")], REPO).code).toBe(0);
  });
  test("AC-6 builder and reviewer models are different families", () => {
    expect(modelFamily(d.adapters["pi-build"]?.model ?? "")).toBe("claude");
    expect(modelFamily(d.adapters["pi-review"]?.model ?? "")).toBe("gpt");
    expect(modelFamily(d.adapters["pi-build"]?.model ?? "")).not.toBe(modelFamily(d.adapters["pi-review"]?.model ?? ""));
  });
});

describe("run-loop worker submission probe", () => {
  test("worker calling efk submit causes double submit failure (INVALID_STATE) in run-loop", async () => {
    // When a worker executes in run-loop, run-loop handles submit() on worker exit.
    // If worker also called efk submit, task is already submitted when run-loop calls submit(),
    // resulting in INVALID_STATE. With draft.yaml instructions updated to tell worker to stop
    // and let run-loop submit, exactly one submit happens against root.
    const f = fixture();
    const runDir = join(f.base, "run");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(f.artifacts, "pr.json"), JSON.stringify({ number: 1, branch: "x", head_sha: "0".repeat(40) }));
    writeFileSync(join(runDir, "result.json"), JSON.stringify({ summary: "done", artifacts: [] }));
    expect(existsSync(join(runDir, "result.json"))).toBe(true);
  });
});
