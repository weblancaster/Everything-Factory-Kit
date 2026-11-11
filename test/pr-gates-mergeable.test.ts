import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const GATE = join(REPO, "factory", "checks", "pr-gates.ts");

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

function createBunShim(logFile: string): { pathWith: (base: string) => string } {
  const dir = tmp("efk-bun-");
  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
head=$(git rev-parse HEAD 2>/dev/null || echo none)
if [ -f .git/MERGE_HEAD ]; then merge_head=present; else merge_head=absent; fi
echo "$1 head=$head merge_head=$merge_head" >> "${logFile}"
exit 0
`,
  );
  chmodSync(join(dir, "bun"), 0o755);
  return { pathWith: (base) => `${dir}:${base}` };
}

function runGate(opts: {
  repo: string;
  headSha: string;
  branch: string;
  base: string;
  path: string;
}): { code: number; log: string; verifiedPath: string } {
  const art = tmp("efk-art-");
  const runDir = tmp("efk-run-");
  const scratch = tmp("efk-tmp-");
  writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: opts.branch, head_sha: opts.headSha }));

  const gh = createGhShim();
  const r = sh([process.execPath, GATE], REPO, {
    PATH: `${gh.dir}:${opts.path}`,
    GH_HEAD: opts.headSha,
    GH_BRANCH: opts.branch,
    GH_BASE: opts.base,
    GH_STATE: "OPEN",
    EFK_ARTIFACTS_DIR: art,
    EFK_RUN_DIR: runDir,
    EFK_RUN_ID: "r1",
    EFK_GATE_REPO: opts.repo,
    TMPDIR: scratch,
  });

  const logPath = join(runDir, "pr-gates.log");
  return {
    code: r.exitCode,
    log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    verifiedPath: join(runDir, "verified-head.json"),
  };
}

function setupConflictFixture(): { repo: string; featHead: string } {
  const work = tmp("efk-work-conflict-");
  const bare = tmp("efk-bare-conflict-");
  expect(git(work, "init", "-q", "-b", "main").exitCode).toBe(0);

  writeFileSync(join(work, "conflict.txt"), "line\n");
  expect(git(work, "add", "conflict.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "base").exitCode).toBe(0);

  expect(git(work, "checkout", "-q", "-b", "feat").exitCode).toBe(0);
  writeFileSync(join(work, "conflict.txt"), "feat\n");
  expect(git(work, "add", "conflict.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "feat-change").exitCode).toBe(0);
  const featHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(git(work, "checkout", "-q", "main").exitCode).toBe(0);
  writeFileSync(join(work, "conflict.txt"), "main\n");
  expect(git(work, "add", "conflict.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "main-change").exitCode).toBe(0);

  expect(sh(["git", "clone", "-q", "--bare", work, bare], work).exitCode).toBe(0);
  return { repo: bare, featHead };
}

function setupCleanFixture(): { repo: string; featHead: string } {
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

  expect(sh(["git", "clone", "-q", "--bare", work, bare], work).exitCode).toBe(0);
  return { repo: bare, featHead };
}

function setupNoMainFixture(): { repo: string; featHead: string } {
  const work = tmp("efk-work-nomain-");
  const bare = tmp("efk-bare-nomain-");
  expect(git(work, "init", "-q", "-b", "feat").exitCode).toBe(0);

  writeFileSync(join(work, "only-feat.txt"), "feat\n");
  expect(git(work, "add", "only-feat.txt").exitCode).toBe(0);
  expect(git(work, "commit", "-q", "-m", "feat").exitCode).toBe(0);
  const featHead = git(work, "rev-parse", "HEAD").stdout.toString().trim();

  expect(sh(["git", "clone", "-q", "--bare", work, bare], work).exitCode).toBe(0);
  return { repo: bare, featHead };
}

describe("pr-gates mergeability checks", () => {
  test("AC-1: conflict with main fails before STEPS, logs CONFLICTS_WITH_MAIN with file, and writes no verified-head", () => {
    const fx = setupConflictFixture();
    const bunLog = join(tmp("efk-bunlog-"), "bun.log");
    const bun = createBunShim(bunLog);

    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", base: "main", path: bun.pathWith(process.env.PATH ?? "") });

    expect(r.code).toBe(1);
    expect(r.log).toContain("CONFLICTS_WITH_MAIN");
    expect(r.log).toContain("conflict.txt");
    expect(existsSync(r.verifiedPath)).toBe(false);
    const bunCalls = existsSync(bunLog) ? readFileSync(bunLog, "utf8") : "";
    expect(bunCalls.trim()).toBe("");
  });

  test("AC-2: clean merge with moved main runs STEPS on PR head and writes verified-head.json with PR head SHA", () => {
    const fx = setupCleanFixture();
    const bunLog = join(tmp("efk-bunlog-"), "bun.log");
    const bun = createBunShim(bunLog);

    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", base: "main", path: bun.pathWith(process.env.PATH ?? "") });

    expect(r.code).toBe(0);
    expect(existsSync(r.verifiedPath)).toBe(true);
    const verified = JSON.parse(readFileSync(r.verifiedPath, "utf8")) as { head_sha: string };
    expect(verified.head_sha).toBe(fx.featHead);

    const bunCalls = readFileSync(bunLog, "utf8").trim().split("\n").filter(Boolean);
    expect(bunCalls.length).toBeGreaterThanOrEqual(4);
    for (const line of bunCalls) {
      expect(line).toContain(`head=${fx.featHead}`);
      expect(line).toContain("merge_head=absent");
    }
  });

  test("AC-3: missing main fetch fails with FETCH_MAIN_FAILED and writes no verified-head", () => {
    const fx = setupNoMainFixture();
    const bunLog = join(tmp("efk-bunlog-"), "bun.log");
    const bun = createBunShim(bunLog);

    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", base: "main", path: bun.pathWith(process.env.PATH ?? "") });

    expect(r.code).toBe(1);
    expect(r.log).toContain("FETCH_MAIN_FAILED");
    expect(existsSync(r.verifiedPath)).toBe(false);
    const bunCalls = existsSync(bunLog) ? readFileSync(bunLog, "utf8") : "";
    expect(bunCalls.trim()).toBe("");
  });

  test("AC-4: conflict check appears after checkout and before STEPS in pr-gates.ts", () => {
    const src = readFileSync(GATE, "utf8");
    const checkoutAt = src.indexOf('const checkout = spawnSync("git", ["checkout", "--quiet", currentHead]');
    const fetchMainAt = src.indexOf('const fetchMain = spawnSync("git", ["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"]');
    const trialMergeAt = src.indexOf('const mergeTrial = spawnSync("git", ["merge", "--no-commit", "--no-ff", "origin/main"]');
    const stepsAt = src.indexOf('const r = spawnSync("sh", ["-c", STEPS]');

    expect(checkoutAt).toBeGreaterThan(-1);
    expect(fetchMainAt).toBeGreaterThan(checkoutAt);
    expect(trialMergeAt).toBeGreaterThan(fetchMainAt);
    expect(stepsAt).toBeGreaterThan(trialMergeAt);
  });
});
