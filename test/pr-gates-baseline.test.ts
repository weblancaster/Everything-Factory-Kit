import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failNameToPattern } from "../.factory/config/checks/pr-gates";

const REPO = join(import.meta.dir, "..");
const GATE = join(REPO, ".factory", "config", "checks", "pr-gates.ts");

const tmp = (prefix: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

function git(cwd: string, ...args: string[]) {
  return sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd);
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

function createBunShim(logFile: string): { dir: string } {
  const dir = tmp("efk-bun-");
  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
head=$(git rev-parse HEAD 2>/dev/null || echo none)
echo "$head :: $*" >> "${logFile}"
case "$1 $2" in
  "install --frozen-lockfile") exit 0 ;;
  "run lint") [ "$BUN_FAIL_LINT" = "1" ] && exit 1 || exit 0 ;;
  "run typecheck") exit 0 ;;
  *)
    if [ "$1" = "test" ]; then
      if [ "$head" = "$PR_HEAD" ]; then
        if [ -n "$PR_FAIL_LINES" ]; then
          printf "%s\\n" "$PR_FAIL_LINES" | while IFS= read -r line; do [ -n "$line" ] && echo "(fail) $line" >&2; done
        fi
        if [ "$PR_TEST_EXIT" = "0" ]; then exit 0; else exit 1; fi
      fi
      if [ "$head" = "$MAIN_HEAD" ]; then
        if [ "$MAIN_TEST_SLEEP_MS" != "" ]; then
          sleep "$(awk "BEGIN { print $MAIN_TEST_SLEEP_MS / 1000 }")"
        fi
        if [ -n "$MAIN_FAIL_LINES" ]; then
          printf "%s\\n" "$MAIN_FAIL_LINES" | while IFS= read -r line; do [ -n "$line" ] && echo "(fail) $line" >&2; done
        fi
        if [ "$MAIN_TEST_EXIT" = "0" ]; then exit 0; else exit 1; fi
      fi
      exit 1
    fi
    exit 0 ;;
esac
`,
  );
  chmodSync(join(dir, "bun"), 0o755);
  return { dir };
}

function setupFixture(): { repo: string; featHead: string; mainHead: string } {
  const work = tmp("efk-work-");
  const bare = tmp("efk-bare-");
  expect(git(work, "init", "-q", "-b", "main").exitCode).toBe(0);

  writeFileSync(join(work, "base.txt"), "base\n");
  expect(git(work, "add", "base.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "base").exitCode).toBe(0);

  expect(git(work, "checkout", "-q", "-b", "feat").exitCode).toBe(0);
  writeFileSync(join(work, "feat.txt"), "feat\n");
  expect(git(work, "add", "feat.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "feat").exitCode).toBe(0);
  const featHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(git(work, "checkout", "-q", "main").exitCode).toBe(0);
  writeFileSync(join(work, "main.txt"), "main\n");
  expect(git(work, "add", "main.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "main").exitCode).toBe(0);
  const mainHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(sh(["git", "clone", "-q", "--bare", work, bare], work).exitCode).toBe(0);
  return { repo: bare, featHead, mainHead };
}

function runGate(opts: {
  repo: string;
  featHead: string;
  mainHead: string;
  prFailLines: string;
  mainFailLines: string;
  prTestExit?: string;
  mainTestExit?: string;
  failLint?: boolean;
  deadlineMs?: number;
  mainSleepMs?: number;
}): { code: number; log: string; verifiedPath: string; bunLog: string; scratch: string } {
  const art = tmp("efk-art-");
  const runDir = tmp("efk-run-");
  const scratch = tmp("efk-tmp-");
  const home = tmp("efk-home-");
  const bunLogFile = join(tmp("efk-bunlog-"), "bun.log");
  writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: "feat", head_sha: opts.featHead }));

  const gh = createGhShim();
  const bun = createBunShim(bunLogFile);

  const r = Bun.spawnSync([process.execPath, GATE], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: `${gh.dir}:${bun.dir}:${process.env.PATH ?? ""}`,
      GH_HEAD: opts.featHead,
      GH_BRANCH: "feat",
      GH_BASE: "main",
      GH_STATE: "OPEN",
      PR_HEAD: opts.featHead,
      MAIN_HEAD: opts.mainHead,
      PR_FAIL_LINES: opts.prFailLines,
      MAIN_FAIL_LINES: opts.mainFailLines,
      PR_TEST_EXIT: opts.prTestExit ?? "1",
      MAIN_TEST_EXIT: opts.mainTestExit ?? "1",
      BUN_FAIL_LINT: opts.failLint ? "1" : "0",
      MAIN_TEST_SLEEP_MS: opts.mainSleepMs ? String(opts.mainSleepMs) : "",
      ...(opts.deadlineMs ? { EFK_GATE_DEADLINE_MS: String(opts.deadlineMs) } : {}),
      EFK_ARTIFACTS_DIR: art,
      EFK_RUN_DIR: runDir,
      EFK_RUN_ID: "r1",
      EFK_GATE_REPO: opts.repo,
      TMPDIR: scratch,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });

  const logPath = join(runDir, "pr-gates.log");
  return {
    code: r.exitCode,
    log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    verifiedPath: join(runDir, "verified-head.json"),
    bunLog: existsSync(bunLogFile) ? readFileSync(bunLogFile, "utf8") : "",
    scratch,
  };
}

describe("pr-gates baseline red", () => {
  test("AC-8: matching PR and main failing names exits 13, logs BASELINE_RED, and writes no verified-head", () => {
    const fx = setupFixture();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "a > x",
      mainFailLines: "a > x",
    });

    expect(r.code).toBe(13);
    expect(r.log).toContain("BASELINE_RED");
    expect(existsSync(r.verifiedPath)).toBe(false);
  });

  test("AC-9a: main passing PR failing name exits 1 and logs GATES_FAIL", () => {
    const fx = setupFixture();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "a > x",
      mainFailLines: "",
      mainTestExit: "0",
    });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9b: PR with two failing names and main reproducing only one exits 1", () => {
    const fx = setupFixture();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "a > x\nb > y",
      mainFailLines: "a > x",
    });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9c: PR bun test failure with no (fail) lines exits 1 and skips main rerun clone", () => {
    const fx = setupFixture();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "",
      mainFailLines: "a > x",
    });
    expect(r.code).toBe(1);
    const bunLines = r.bunLog.trim().split("\n").filter(Boolean);
    expect(bunLines.some((line) => line.includes(fx.mainHead))).toBe(false);
  });

  test("AC-9d: lint failure exits 1 and skips main rerun clone", () => {
    const fx = setupFixture();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "a > x",
      mainFailLines: "a > x",
      failLint: true,
    });
    expect(r.code).toBe(1);
    const bunLines = r.bunLog.trim().split("\n").filter(Boolean);
    expect(bunLines.some((line) => line.includes("test -t"))).toBe(false);
    expect(bunLines.some((line) => line.includes(fx.mainHead))).toBe(false);
  });

  test("AC-10: -t pattern escapes regex chars/unicode and is passed to main bun test", () => {
    const fx = setupFixture();
    const tricky = "a > (weird) [x].*+?| > ü";
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: tricky,
      mainFailLines: tricky,
    });

    expect(r.code).toBe(13);
    const line = r.bunLog.split("\n").find((x) => x.includes(`${fx.mainHead} :: test -t `));
    expect(line).toBeDefined();
    const expectedPattern = failNameToPattern(tricky);
    expect(line).toContain(expectedPattern);
  });

  test("AC-14: real bun output line works with failNameToPattern and bun test -t", () => {
    const fixture = join(REPO, "test", "fixtures", "bun-baseline");
    const first = Bun.spawnSync(["bun", "test", "./spec/baseline.case.ts"], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    const out1 = `${first.stdout.toString()}${first.stderr.toString()}`;
    expect(out1).toContain("(fail) a > x");

    const pattern = failNameToPattern("a > x");
    const second = Bun.spawnSync(["bun", "test", "./spec/baseline.case.ts", "-t", pattern], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    const out2 = `${second.stdout.toString()}${second.stderr.toString()}`;
    expect(out2).toContain("(fail) a > x");
    expect(out2).not.toContain("matched 0 tests");
  });

  test("AC-15: deadline overrun during main rerun exits 1 within budget, logs BASELINE_TIMEOUT, and removes temp clones", () => {
    const fx = setupFixture();
    const started = Date.now();
    const r = runGate({
      repo: fx.repo,
      featHead: fx.featHead,
      mainHead: fx.mainHead,
      prFailLines: "a > x",
      mainFailLines: "a > x",
      deadlineMs: 1200,
      mainSleepMs: 4000,
    });
    const elapsed = Date.now() - started;

    expect(r.code).toBe(1);
    expect(elapsed).toBeLessThan(2000);
    expect(r.log).toContain("BASELINE_TIMEOUT");
    const leftovers = readdirSync(r.scratch).filter((x) => x.startsWith("efk-gate-r1") || x.startsWith("efk-gate-main-r1"));
    expect(leftovers).toEqual([]);
  });
});
