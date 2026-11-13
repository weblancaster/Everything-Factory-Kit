import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namesToPattern, parseFailNames } from "../.factory/config/checks/pr-gates";

const REPO = join(import.meta.dir, "..");
const GATE = join(REPO, ".factory", "config", "checks", "pr-gates.ts");

const tmp = (prefix: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

function git(cwd: string, ...args: string[]) {
  return sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd);
}

function makeRepo(): { bare: string; featHead: string; mainHead: string } {
  const work = tmp("efk-baseline-work-");
  const bare = tmp("efk-baseline-bare-");
  expect(git(work, "init", "-q", "-b", "main").exitCode).toBe(0);
  writeFileSync(join(work, "README.md"), "x\n");
  expect(git(work, "add", "README.md").exitCode).toBe(0);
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
  return { bare, featHead, mainHead };
}

function makeGhShim(): string {
  const dir = tmp("efk-baseline-gh-");
  writeFileSync(join(dir, "gh"), `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then
  printf '{"headRefOid":"%s","headRefName":"%s","baseRefName":"%s","state":"%s"}\\n' "$GH_HEAD" "$GH_BRANCH" "$GH_BASE" "$GH_STATE"
  exit 0
fi
exit 1
`);
  chmodSync(join(dir, "gh"), 0o755);
  return dir;
}

function makeBunShim(scriptBody: string): { dir: string; log: string } {
  const dir = tmp("efk-baseline-bun-");
  const log = join(dir, "bun.log");
  writeFileSync(join(dir, "bun"), `#!/bin/sh
set -eu
LOG_FILE="${log}"
echo "$PWD :: $*" >> "$LOG_FILE"
${scriptBody}
`);
  chmodSync(join(dir, "bun"), 0o755);
  return { dir, log };
}

function runGate(opts: {
  repo: string;
  headSha: string;
  branch?: string;
  bunScript: string;
  extraEnv?: Record<string, string>;
}): { code: number; log: string; runDir: string; tmpBase: string; verifiedPath: string; bunLog: string } {
  const art = tmp("efk-baseline-art-");
  const runDir = tmp("efk-baseline-run-");
  const tmpBase = tmp("efk-baseline-tmp-");
  writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: opts.branch ?? "feat", head_sha: opts.headSha }));
  const gh = makeGhShim();
  const bun = makeBunShim(opts.bunScript);
  const r = Bun.spawnSync([process.execPath, GATE], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: `${gh}:${bun.dir}:${process.env.PATH ?? ""}`,
      GH_HEAD: opts.headSha,
      GH_BRANCH: opts.branch ?? "feat",
      GH_BASE: "main",
      GH_STATE: "OPEN",
      EFK_ARTIFACTS_DIR: art,
      EFK_RUN_DIR: runDir,
      EFK_RUN_ID: "r1",
      EFK_GATE_REPO: opts.repo,
      TMPDIR: tmpBase,
      ...(opts.extraEnv ?? {}),
    },
  });
  const logPath = join(runDir, "pr-gates.log");
  return {
    code: r.exitCode,
    log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
    runDir,
    tmpBase,
    verifiedPath: join(runDir, "verified-head.json"),
    bunLog: bun.log,
  };
}

describe("self-101 pr-gates baseline-red", () => {
  test("AC-8: PR/main matching failing tests exits 13, logs BASELINE_RED, and writes no verified-head.json", () => {
    const fx = makeRepo();
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then
  exit 0
fi
if [ "$1" = "test" ]; then
  nfile="${tmp("efk-n-")}/n"
  n=1
  if [ -f "$nfile" ]; then n=$(($(cat "$nfile")+1)); fi
  mkdir -p "$(dirname "$nfile")"
  echo "$n" > "$nfile"
  if [ "$n" -eq 1 ]; then
    echo "(fail) a > x" >&2
    exit 1
  fi
  echo "(fail) a > x" >&2
  exit 1
fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(13);
    expect(r.log).toContain("BASELINE_RED");
    expect(existsSync(r.verifiedPath)).toBe(false);
  });

  test("AC-9a: main run passes failed name -> exit 1 and GATES_FAIL", () => {
    const fx = makeRepo();
    const counter = join(tmp("efk-c-"), "n");
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then
  exit 0
fi
if [ "$1" = "test" ]; then
  n=1
  if [ -f "${counter}" ]; then n=$(($(cat "${counter}")+1)); fi
  mkdir -p "$(dirname "${counter}")"
  echo "$n" > "${counter}"
  if [ "$n" -eq 1 ]; then
    echo "(fail) a > x" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9b: PR fails two names, main fails one -> exit 1", () => {
    const fx = makeRepo();
    const counter = join(tmp("efk-c-"), "n");
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then exit 0; fi
if [ "$1" = "test" ]; then
  n=1
  if [ -f "${counter}" ]; then n=$(($(cat "${counter}")+1)); fi
  mkdir -p "$(dirname "${counter}")"
  echo "$n" > "${counter}"
  if [ "$n" -eq 1 ]; then
    echo "(fail) a > x" >&2
    echo "(fail) b > y" >&2
    exit 1
  fi
  echo "(fail) a > x" >&2
  exit 1
fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(1);
    expect(r.log).toContain("GATES_FAIL");
  });

  test("AC-9c: PR bun test fails with no (fail) lines -> exit 1 and no main clone", () => {
    const fx = makeRepo();
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then exit 0; fi
if [ "$1" = "test" ]; then
  echo "failed for unknown reason" >&2
  exit 1
fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(1);
    expect(existsSync(join(r.tmpBase, "efk-gate-main-r1"))).toBe(false);
  });

  test("AC-9d: lint fails -> exit 1 and no main clone", () => {
    const fx = makeRepo();
    const bunScript = `
if [ "$1" = "install" ]; then exit 0; fi
if [ "$1" = "run" ] && [ "$2" = "lint" ]; then exit 1; fi
if [ "$1" = "run" ] && [ "$2" = "typecheck" ]; then exit 0; fi
if [ "$1" = "test" ]; then echo "(fail) should-not-run"; exit 1; fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(1);
    expect(existsSync(join(r.tmpBase, "efk-gate-main-r1"))).toBe(false);
  });

  test("AC-10: namesToPattern escapes regex chars/unicode and hook passes the pattern to bun test -t", () => {
    const fx = makeRepo();
    const tricky = "a ( ) [ ] . * + ? | ü > x";
    const counter = join(tmp("efk-c-"), "n");
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then exit 0; fi
if [ "$1" = "test" ]; then
  n=1
  if [ -f "${counter}" ]; then n=$(($(cat "${counter}")+1)); fi
  mkdir -p "$(dirname "${counter}")"
  echo "$n" > "${counter}"
  if [ "$n" -eq 1 ]; then
    echo "(fail) ${tricky}" >&2
    exit 1
  fi
  echo "(fail) ${tricky}" >&2
  exit 1
fi
exit 0
`;
    const r = runGate({ repo: fx.bare, headSha: fx.featHead, bunScript });
    expect(r.code).toBe(13);
    const expected = namesToPattern([tricky]);
    const calls = readFileSync(r.bunLog, "utf8");
    expect(calls).toContain(`test -t ${expected}`);
  });

  test("AC-14: real bun pattern from real fail line matches bun test -t for fixture", () => {
    const fixture = join(REPO, "test", "fixtures", "bun-baseline");
    const run = Bun.spawnSync(["bun", "test", "./case.ts"], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    const out = `${run.stdout.toString()}${run.stderr.toString()}`;
    const names = parseFailNames(out);
    expect(names).toContain("a > x");
    const pattern = namesToPattern(["a > x"]);

    const rerun = Bun.spawnSync(["bun", "test", "./case.ts", "-t", pattern], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
    const rerunOut = `${rerun.stdout.toString()}${rerun.stderr.toString()}`;
    expect(rerunOut).toContain("(fail) a > x");
    expect(rerunOut).not.toContain("matched 0 tests");
  });

  test("AC-15: deadline overrun in main rerun exits 1 within budget, logs BASELINE_TIMEOUT, and removes temp clones", () => {
    const fx = makeRepo();
    const counter = join(tmp("efk-c-"), "n");
    const bunScript = `
if [ "$1" = "install" ] || { [ "$1" = "run" ] && { [ "$2" = "lint" ] || [ "$2" = "typecheck" ]; }; }; then exit 0; fi
if [ "$1" = "test" ]; then
  n=1
  if [ -f "${counter}" ]; then n=$(($(cat "${counter}")+1)); fi
  mkdir -p "$(dirname "${counter}")"
  echo "$n" > "${counter}"
  if [ "$n" -eq 1 ]; then
    echo "(fail) a > x" >&2
    exit 1
  fi
  sleep 2
  echo "(fail) a > x" >&2
  exit 1
fi
exit 0
`;

    const start = Date.now();
    const r = runGate({
      repo: fx.bare,
      headSha: fx.featHead,
      bunScript,
      extraEnv: { EFK_GATE_DEADLINE_MS: "700" },
    });
    const elapsed = Date.now() - start;
    expect(r.code).toBe(1);
    expect(elapsed).toBeLessThan(2500);
    expect(r.log).toContain("BASELINE_TIMEOUT");
    expect(existsSync(join(r.tmpBase, "efk-gate-r1"))).toBe(false);
    expect(existsSync(join(r.tmpBase, "efk-gate-main-r1"))).toBe(false);
    rmSync(r.tmpBase, { recursive: true, force: true });
  });
});
