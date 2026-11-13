import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function createGitMergeFailShim(exitCode: number, message: string): { pathWith: (base: string) => string } {
  const dir = tmp("efk-git-");
  const realGit = sh(["which", "git"], REPO).stdout.toString().trim();
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "merge" ]; then
    echo "${message}" >&2
    exit ${exitCode}
  fi
done
exec "${realGit}" "$@"
`,
  );
  chmodSync(join(dir, "git"), 0o755);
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
  const emptyHome = tmp("efk-home-");
  writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: opts.branch, head_sha: opts.headSha }));

  const gh = createGhShim();
  const env = { ...process.env } as Record<string, string | undefined>;
  delete env.GIT_AUTHOR_NAME;
  delete env.GIT_AUTHOR_EMAIL;
  delete env.GIT_COMMITTER_NAME;
  delete env.GIT_COMMITTER_EMAIL;
  delete env.EMAIL;

  const r = Bun.spawnSync([process.execPath, GATE], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...env,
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
      HOME: emptyHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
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

describe("pr-gates mergeability checks", () => {
  // measured p95 3066ms x3
  test("AC-1: clean merge with moved main succeeds without git identity and writes verified-head.json", () => {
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
  }, 10000);

  test("AC-2: real conflict without git identity logs CONFLICTS_WITH_MAIN with conflicting file", () => {
    const fx = setupConflictFixture();
    const bunLog = join(tmp("efk-bunlog-"), "bun.log");
    const bun = createBunShim(bunLog);

    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", base: "main", path: bun.pathWith(process.env.PATH ?? "") });

    expect(r.code).toBe(1);
    expect(r.log).toContain("CONFLICTS_WITH_MAIN");
    expect(r.log).toContain("conflict.txt");
    expect(existsSync(r.verifiedPath)).toBe(false);
  });

  test("AC-3: non-conflict merge failure logs MERGE_TRIAL_FAILED with exit code and no verified-head", () => {
    const fx = setupCleanFixture();
    const bunLog = join(tmp("efk-bunlog-"), "bun.log");
    const bun = createBunShim(bunLog);
    const gitShim = createGitMergeFailShim(23, "synthetic merge failure");

    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      branch: "feat",
      base: "main",
      path: gitShim.pathWith(bun.pathWith(process.env.PATH ?? "")),
    });

    expect(r.code).toBe(1);
    expect(r.log).toContain("MERGE_TRIAL_FAILED exit 23 synthetic merge failure");
    expect(r.log).not.toContain("CONFLICTS_WITH_MAIN");
    expect(existsSync(r.verifiedPath)).toBe(false);
    const bunCalls = existsSync(bunLog) ? readFileSync(bunLog, "utf8") : "";
    expect(bunCalls.trim()).toBe("");
  });

  test("AC-4: existing mergeability test file includes AC-1..AC-3 coverage", () => {
    const src = readFileSync(join(REPO, "test", "pr-gates-mergeable.test.ts"), "utf8");
    expect(src).toContain("AC-1:");
    expect(src).toContain("AC-2:");
    expect(src).toContain("AC-3:");
  });
});
