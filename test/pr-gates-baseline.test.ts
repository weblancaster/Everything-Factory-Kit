import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failingNameToPattern, failingNamesFromOutput } from "../.factory/config/checks/pr-gates";

const REPO = join(import.meta.dir, "..");
const GATE = join(REPO, ".factory", "config", "checks", "pr-gates.ts");

const tmp = (prefix: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

function git(cwd: string, ...args: string[]) {
  return sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd);
}

function setupCleanFixture(): { repo: string; featHead: string; mainHead: string } {
  const work = tmp("efk-work-clean-");
  const bare = tmp("efk-bare-clean-");
  expect(git(work, "init", "-q", "-b", "main").exitCode).toBe(0);

  writeFileSync(join(work, "base.txt"), "base\n");
  expect(git(work, "add", "base.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "base").exitCode).toBe(0);

  expect(git(work, "checkout", "-q", "-b", "feat").exitCode).toBe(0);
  writeFileSync(join(work, "feat.txt"), "feat\n");
  expect(git(work, "add", "feat.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "feat-change").exitCode).toBe(0);
  const featHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(git(work, "checkout", "-q", "main").exitCode).toBe(0);
  writeFileSync(join(work, "main.txt"), "main\n");
  expect(git(work, "add", "main.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "main-change").exitCode).toBe(0);
  const mainHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(sh(["git", "clone", "-q", "--bare", work, bare], work).exitCode).toBe(0);
  return { repo: bare, featHead, mainHead };
}

function createGhShim(): { dir: string } {
  const dir = tmp("efk-gh-");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "pr view")
    printf '{"headRefOid":"%s","headRefName":"%s","baseRefName":"%s","state":"%s"}\\n' "$GH_HEAD" "$GH_BRANCH" "$GH_BASE" "$GH_STATE" ;;
esac
exit 0
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return { dir };
}

function createGitShim(logFile: string): { dir: string } {
  const dir = tmp("efk-git-");
  const realGit = sh(["which", "git"], REPO).stdout.toString().trim();
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh
echo "$*" >> "${logFile}"
exec "${realGit}" "$@"
`,
  );
  chmodSync(join(dir, "git"), 0o755);
  return { dir };
}

function createBunShim(logFile: string): { dir: string } {
  const dir = tmp("efk-bun-");
  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
head=$(git rev-parse HEAD 2>/dev/null || echo none)
target=pr
[ "$head" = "$MAIN_HEAD" ] && target=main
echo "target=$target head=$head args:$*" >> "${logFile}"

if [ "$1" = "install" ]; then
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "lint" ]; then
  [ "\${BUN_LINT_FAIL:-0}" = "1" ] && exit 1
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "typecheck" ]; then
  exit 0
fi
if [ "$1" = "test" ]; then
  if [ "$target" = "main" ] && [ "\${BUN_MAIN_SLEEP_SEC:-0}" != "0" ]; then
    sleep "\${BUN_MAIN_SLEEP_SEC}"
  fi
  if [ "$target" = "main" ]; then
    [ -n "$MAIN_TEST_OUTPUT" ] && printf "%s\\n" "$MAIN_TEST_OUTPUT" >&2
    exit "\${MAIN_TEST_EXIT:-0}"
  fi
  [ -n "$PR_TEST_OUTPUT" ] && printf "%s\\n" "$PR_TEST_OUTPUT" >&2
  exit "\${PR_TEST_EXIT:-0}"
fi

exit 0
`,
  );
  chmodSync(join(dir, "bun"), 0o755);
  return { dir };
}

function runGate(opts: {
  repo: string;
  headSha: string;
  mainSha: string;
  env?: Record<string, string>;
}): { code: number; log: string; verifiedPath: string; bunLog: string; gitLog: string; scratch: string; elapsedMs: number } {
  const art = tmp("efk-art-");
  const runDir = tmp("efk-run-");
  const scratch = tmp("efk-tmp-");
  const emptyHome = tmp("efk-home-");
  const bunLog = join(tmp("efk-bunlog-"), "bun.log");
  const gitLog = join(tmp("efk-gitlog-"), "git.log");
  writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: "feat", head_sha: opts.headSha }));

  const gh = createGhShim();
  const gitShim = createGitShim(gitLog);
  const bunShim = createBunShim(bunLog);

  const started = Date.now();
  const r = Bun.spawnSync([process.execPath, GATE], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: `${gh.dir}:${bunShim.dir}:${gitShim.dir}:${process.env.PATH ?? ""}`,
      GH_HEAD: opts.headSha,
      GH_BRANCH: "feat",
      GH_BASE: "main",
      GH_STATE: "OPEN",
      EFK_ARTIFACTS_DIR: art,
      EFK_RUN_DIR: runDir,
      EFK_RUN_ID: "r1",
      EFK_GATE_REPO: opts.repo,
      TMPDIR: scratch,
      HOME: emptyHome,
      MAIN_HEAD: opts.mainSha,
      ...opts.env,
    },
  });
  const elapsedMs = Date.now() - started;

  const logPath = join(runDir, "pr-gates.log");
  return {
    code: r.exitCode,
    log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    verifiedPath: join(runDir, "verified-head.json"),
    bunLog: existsSync(bunLog) ? readFileSync(bunLog, "utf8") : "",
    gitLog: existsSync(gitLog) ? readFileSync(gitLog, "utf8") : "",
    scratch,
    elapsedMs,
  };
}

describe("pr-gates baseline red", () => {
  test("AC-16: real bun output with timing suffix still reproduces on main → exit 13", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo, headSha: fx.featHead, mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1", PR_TEST_OUTPUT: "(fail) a > x [0.15ms]",
        MAIN_TEST_EXIT: "1", MAIN_TEST_OUTPUT: "(fail) a > x [2.03ms]",
      },
    });
    expect(r.code).toBe(13);
    expect(r.log).toContain("BASELINE_RED");
    expect(r.bunLog).toContain("-t ^a x$");
  });

  test("AC-17: failingNamesFromOutput strips bun timing + ANSI", () => {
    const out = "\u001b[31m(fail)\u001b[0m a > x [0.15ms]\n(fail) b > y [1.20s]\n(pass) c [1ms]\n";
    expect(failingNamesFromOutput(out)).toEqual(["a > x", "b > y"]);
  });

  // measured p95 3531ms x3
  test("AC-8: matching failing test names on main exits 13, logs BASELINE_RED, and writes no verified-head", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: "(fail) a > x",
        MAIN_TEST_EXIT: "1",
        MAIN_TEST_OUTPUT: "(fail) a > x",
      },
    });

    expect(r.code).toBe(13);
    expect(r.log).toContain("BASELINE_RED");
    expect(existsSync(r.verifiedPath)).toBe(false);
  }, 11000);

  // measured p95 2715ms x3
  test("AC-9a: main passing the PR failing test exits 1 and logs GATES_FAIL", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: "(fail) a > x",
        MAIN_TEST_EXIT: "0",
        MAIN_TEST_OUTPUT: "",
      },
    });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  }, 9000);

  // measured p95 2517ms x3
  test("AC-9b: PR failing two names but main reproducing one exits 1", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: "(fail) a > x\n(fail) b > y",
        MAIN_TEST_EXIT: "1",
        MAIN_TEST_OUTPUT: "(fail) a > x",
      },
    });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  }, 8000);

  // measured p95 2723ms x3
  test("AC-9c: PR bun test failing with no (fail) lines exits 1 and does not clone main", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: "some other failure text",
      },
    });
    expect(r.code).toBe(1);
    expect(r.gitLog).not.toContain("efk-gate-main-r1");
  }, 9000);

  test("AC-9d: lint failure exits 1 and does not clone main", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        BUN_LINT_FAIL: "1",
      },
    });
    expect(r.code).toBe(1);
    expect(r.gitLog).not.toContain("efk-gate-main-r1");
  });

  test("AC-10: main rerun -t regex escapes metacharacters and unicode exactly", () => {
    const fx = setupCleanFixture();
    const failName = "a ( ) [ ] . * + ? | ü > x";
    const expectedPattern = failingNameToPattern(failName);
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: `(fail) ${failName}`,
        MAIN_TEST_EXIT: "1",
        MAIN_TEST_OUTPUT: `(fail) ${failName}`,
      },
    });

    expect(r.code).toBe(13);
    const mainTestCall = r.bunLog.split("\n").find((line) => line.includes("target=main") && line.includes("args:test -t ")) ?? "";
    expect(mainTestCall).toContain(`args:test -t ${expectedPattern}`);
  });

  test("AC-14: exported name-to-pattern works with real bun output from fixture and matches bun test -t", () => {
    const fixture = join(import.meta.dir, "fixtures", "bun-baseline");
    const run = Bun.spawnSync(["bun", "test", "./case.ts"], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(1);
    const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    const failLine = output.split(/\r?\n/).find((line) => line.includes("(fail) a > x")) ?? "";
    expect(failLine).toContain("(fail) a > x");

    const pattern = failingNameToPattern("a > x");
    const rerun = Bun.spawnSync(["bun", "test", "./case.ts", "-t", pattern], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    const rerunOut = `${rerun.stdout.toString()}\n${rerun.stderr.toString()}`;
    expect(rerunOut).toContain("(fail) a > x");
    expect(rerunOut).not.toContain("matched 0 tests");
  });

  // measured p95 3991ms x3
  test("AC-15: deadline overrun in main rerun exits 1 within budget, logs BASELINE_TIMEOUT, and removes temp clones", () => {
    const fx = setupCleanFixture();
    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      mainSha: fx.mainHead,
      env: {
        PR_TEST_EXIT: "1",
        PR_TEST_OUTPUT: "(fail) a > x",
        MAIN_TEST_EXIT: "1",
        MAIN_TEST_OUTPUT: "(fail) a > x",
        BUN_MAIN_SLEEP_SEC: "10",
        EFK_GATE_DEADLINE_MS: "3500",
      },
    });

    expect(r.code).toBe(1);
    expect(r.elapsedMs).toBeLessThan(5_000);
    expect(r.log).toContain("BASELINE_TIMEOUT");
    expect(existsSync(join(r.scratch, "efk-gate-r1"))).toBe(false);
    expect(existsSync(join(r.scratch, "efk-gate-main-r1"))).toBe(false);
  }, 12000);
});
