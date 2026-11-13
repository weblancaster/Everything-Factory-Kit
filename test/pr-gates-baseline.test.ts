import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractFailNames, nameToPattern } from "../.factory/config/checks/pr-gates";

const REPO = join(import.meta.dir, "..");
const GATE = join(REPO, ".factory", "config", "checks", "pr-gates.ts");
const BUN_BASELINE_FIXTURE = join(REPO, "test", "fixtures", "bun-baseline");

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

function createBunShim(opts: {
  prFails?: string[];
  mainFails?: string[];
  prNoFailLines?: boolean;
  lintFails?: boolean;
  mainSleepMs?: number;
}): { dir: string; logPath: string } {
  const dir = tmp("efk-bun-");
  const prFile = join(dir, "pr-fails.txt");
  const mainFile = join(dir, "main-fails.txt");
  const logPath = join(dir, "bun.log");
  const prBody = (opts.prFails ?? []).length > 0 ? `${(opts.prFails ?? []).join("\n")}\n` : "";
  const mainBody = (opts.mainFails ?? []).length > 0 ? `${(opts.mainFails ?? []).join("\n")}\n` : "";
  writeFileSync(prFile, prBody);
  writeFileSync(mainFile, mainBody);
  writeFileSync(logPath, "");

  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
set -u
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LOG="${logPath}"
head=$(git rev-parse HEAD 2>/dev/null || echo none)
mode=pr
if [ "${"$"}head" = "${"$"}SHIM_MAIN_HEAD" ]; then mode=main; fi
echo "cmd=$1 mode=${"$"}mode head=${"$"}head args=${"$"}*" >> "${"$"}LOG"

if [ "$1" = "install" ]; then exit 0; fi

if [ "$1" = "run" ]; then
  sub="${"$"}{2:-}"
  if [ "${opts.lintFails ? "1" : "0"}" = "1" ] && [ "${"$"}sub" = "lint" ] && [ "${"$"}mode" = "pr" ]; then exit 1; fi
  exit 0
fi

if [ "$1" = "test" ]; then
  if [ "${"$"}{2:-}" = "-t" ]; then
    echo "TEST_T_PATTERN=${"$"}{3:-}" >> "${"$"}LOG"
    if [ "${opts.mainSleepMs ?? 0}" -gt 0 ] && [ "${"$"}mode" = "main" ]; then
      sleep ${Math.max(1, Math.ceil((opts.mainSleepMs ?? 0) / 1000))}
    fi
  fi

  if [ "${"$"}mode" = "pr" ] && [ "${opts.prNoFailLines ? "1" : "0"}" = "1" ]; then
    echo "tests failed" >&2
    exit 1
  fi

  file="${"$"}SELF_DIR/pr-fails.txt"
  if [ "${"$"}mode" = "main" ]; then file="${"$"}SELF_DIR/main-fails.txt"; fi

  if [ ! -s "${"$"}file" ]; then
    exit 0
  fi

  while IFS= read -r line; do
    [ -z "${"$"}line" ] && continue
    echo "(fail) ${"$"}line" >&2
  done < "${"$"}file"
  exit 1
fi

exit 0
`,
  );
  chmodSync(join(dir, "bun"), 0o755);
  return { dir, logPath };
}

function setupRepo(): { repo: string; featHead: string; mainHead: string } {
  const work = tmp("efk-work-baseline-");
  const bare = tmp("efk-bare-baseline-");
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
  headSha: string;
  branch: string;
  mainSha: string;
  path: string;
  deadlineMs?: number;
}): { code: number; log: string; verifiedPath: string; scratch: string; elapsedMs: number } {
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

  const startedAt = Date.now();
  const r = Bun.spawnSync([process.execPath, GATE], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...env,
      PATH: `${gh.dir}:${opts.path}`,
      GH_HEAD: opts.headSha,
      GH_BRANCH: opts.branch,
      GH_BASE: "main",
      GH_STATE: "OPEN",
      SHIM_MAIN_HEAD: opts.mainSha,
      EFK_ARTIFACTS_DIR: art,
      EFK_RUN_DIR: runDir,
      EFK_RUN_ID: "r1",
      EFK_GATE_REPO: opts.repo,
      EFK_VERIFY_BASELINE_RED: "on",
      EFK_GATE_DEADLINE_MS: String(opts.deadlineMs ?? 880_000),
      TMPDIR: scratch,
      HOME: emptyHome,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const logPath = join(runDir, "pr-gates.log");
  return {
    code: r.exitCode,
    log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    verifiedPath: join(runDir, "verified-head.json"),
    scratch,
    elapsedMs,
  };
}

describe("pr-gates baseline-red", () => {
  test("AC-8: PR and main both fail same test name -> exit 13, logs BASELINE_RED, no verified-head", { timeout: 20000 }, () => {
    const fx = setupRepo();
    const bun = createBunShim({ prFails: ["a > x"], mainFails: ["a > x"] });

    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });

    if (r.code !== 13) throw new Error(`expected exit 13; got ${r.code}\n${r.log}\n${readFileSync(bun.logPath, "utf8")}`);
    expect(r.log).toContain("BASELINE_RED");
    expect(existsSync(r.verifiedPath)).toBe(false);
  });

  test("AC-9a: main passes PR failing test -> exit 1 and GATES_FAIL", { timeout: 20000 }, () => {
    const fx = setupRepo();
    const bun = createBunShim({ prFails: ["a > x"], mainFails: [] });
    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9b: PR fails two tests but main reproduces only one -> exit 1", { timeout: 20000 }, () => {
    const fx = setupRepo();
    const bun = createBunShim({ prFails: ["a > x", "b > y"], mainFails: ["a > x"] });
    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9c: PR test failure without (fail) lines exits 1 and does not run main -t rerun", () => {
    const fx = setupRepo();
    const bun = createBunShim({ prNoFailLines: true });
    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(1);
    const bunLog = readFileSync(bun.logPath, "utf8");
    expect(bunLog).not.toContain("TEST_T_PATTERN=");
  });

  test("AC-9d: lint failure exits 1 and does not run main -t rerun", () => {
    const fx = setupRepo();
    const bun = createBunShim({ lintFails: true, prFails: ["a > x"], mainFails: ["a > x"] });
    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(1);
    const bunLog = readFileSync(bun.logPath, "utf8");
    expect(bunLog).not.toContain("TEST_T_PATTERN=");
  });

  test("AC-10: -t pattern escapes regex chars and unicode, and shim log shows argument", { timeout: 20000 }, () => {
    const fx = setupRepo();
    const name = "a ( ) [ ] . * + ? | ü > x";
    const bun = createBunShim({ prFails: [name], mainFails: [name] });
    const r = runGate({ repo: fx.repo, headSha: fx.featHead, branch: "feat", mainSha: fx.mainHead, path: `${bun.dir}:${process.env.PATH ?? ""}` });

    if (r.code !== 13) throw new Error(`expected exit 13; got ${r.code}\n${r.log}\n${readFileSync(bun.logPath, "utf8")}`);
    const log = readFileSync(bun.logPath, "utf8");
    const patternLine = log.split("\n").find((l) => l.startsWith("TEST_T_PATTERN="));
    expect(patternLine).toBeDefined();
    const expected = nameToPattern(name);
    expect(patternLine).toContain(expected);
  });

  test("AC-14: real bun fixture output line feeds nameToPattern and bun -t matches failing test", () => {
    const run1 = sh([process.execPath, "test", "./baseline.case.ts"], BUN_BASELINE_FIXTURE);
    const output1 = `${run1.stdout.toString()}${run1.stderr.toString()}`;
    const failName = extractFailNames(output1).find((n) => n === "a > x");
    expect(failName).toBe("a > x");

    const pattern = nameToPattern(failName!);
    const run2 = sh([process.execPath, "test", "./baseline.case.ts", "-t", pattern], BUN_BASELINE_FIXTURE);
    const output2 = `${run2.stdout.toString()}${run2.stderr.toString()}`;
    expect(output2).toContain("(fail) a > x");
    expect(output2).not.toContain("matched 0 tests");
  });

  test("AC-15: deadline timeout during main rerun logs BASELINE_TIMEOUT, exits 1, and temp clones are removed", { timeout: 20000 }, () => {
    const fx = setupRepo();
    const bun = createBunShim({ prFails: ["a > x"], mainFails: ["a > x"], mainSleepMs: 7000 });

    const r = runGate({
      repo: fx.repo,
      headSha: fx.featHead,
      branch: "feat",
      mainSha: fx.mainHead,
      path: `${bun.dir}:${process.env.PATH ?? ""}`,
      deadlineMs: 5000,
    });

    expect(r.code).toBe(1);
    expect(r.elapsedMs).toBeLessThan(7000);
    expect(r.log).toContain("BASELINE_TIMEOUT");
    expect(existsSync(join(r.scratch, "efk-gate-r1"))).toBe(false);
    expect(existsSync(join(r.scratch, "efk-gate-r1-main"))).toBe(false);
  });
});
