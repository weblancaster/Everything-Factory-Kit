// L1: gate the PR head from pr.json.
// Exit 0: gates pass on PR head and writes verified-head.json.
// Exit 13: baseline red (PR failing tests are reproduced on origin/main).
// Exit 1: all other failures.
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_DEADLINE_MS = 880_000;
const runId = process.env.EFK_RUN_ID ?? "";
const artifacts = process.env.EFK_ARTIFACTS_DIR ?? "";
const runDir = process.env.EFK_RUN_DIR;
const logPath = runDir ? join(runDir, "pr-gates.log") : null;
if (runDir) mkdirSync(runDir, { recursive: true });

const log = (m: string): void => {
  if (logPath) appendFileSync(logPath, `${new Date().toISOString()} ${m}\n`);
};
const fail = (m: string): number => {
  log(m);
  return 1;
};
const firstLine = (s: string): string => s.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? "";
const regexEscape = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

export function parseFailNames(output: string): string[] {
  const names: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^\(fail\)\s+(.+?)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (m?.[1]) names.push(m[1]);
  }
  return names;
}

export function namesToPattern(names: string[]): string {
  const normalized = names.map((name) => regexEscape(name.replaceAll(" > ", " ")));
  return `^(?:${normalized.join("|")})$`;
}

type Pr = { number: number; branch: string; head_sha: string };
function readPr(): Pr | null {
  try {
    const p = JSON.parse(readFileSync(join(artifacts, "pr.json"), "utf8")) as Partial<Pr>;
    const ok =
      typeof p.number === "number" && Number.isInteger(p.number) && p.number > 0 &&
      typeof p.branch === "string" && p.branch !== "" && p.branch === p.branch.trim() && p.branch !== "main" &&
      typeof p.head_sha === "string" && /^[0-9a-f]{40}$/.test(p.head_sha);
    return ok ? (p as Pr) : null;
  } catch {
    return null;
  }
}

type RunResult = { status: number | null; stdout: string; stderr: string; timedOut: boolean };

type Deadline = { endMs: number };
const deadlineMs = Number(process.env.EFK_GATE_DEADLINE_MS ?? DEFAULT_DEADLINE_MS);

function remainingMs(deadline: Deadline): number {
  return Math.max(0, deadline.endMs - Date.now());
}

function run(
  cmd: string,
  args: string[],
  opts: Omit<SpawnSyncOptionsWithStringEncoding, "encoding" | "timeout"> & { deadline: Deadline },
): RunResult {
  const remain = remainingMs(opts.deadline);
  if (remain <= 0) return { status: null, stdout: "", stderr: "", timedOut: true };
  const r = spawnSync(cmd, args, { ...opts, encoding: "utf8", timeout: remain });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut };
}

function runGate(prDir: string, mainDir: string): number {
  const deadline: Deadline = { endMs: Date.now() + (Number.isFinite(deadlineMs) ? Math.max(1, deadlineMs) : DEFAULT_DEADLINE_MS) };

  const pr = readPr();
  if (!pr) return fail("PR_JSON_INVALID pr.json missing or not {number>0, branch(non-blank, not main), head_sha(40 lowercase hex)}");

  const view = run("gh", ["pr", "view", String(pr.number), "--json", "headRefOid,headRefName,baseRefName,state"], { deadline, stdio: "pipe" });
  if (view.timedOut) return fail("BASELINE_TIMEOUT gh pr view timed out");
  if (view.status !== 0) return fail(`GH_VIEW_FAILED exit ${view.status}`);

  let info: { headRefOid?: string; headRefName?: string; baseRefName?: string; state?: string };
  try {
    info = JSON.parse(view.stdout) as typeof info;
  } catch {
    return fail("GH_VIEW_UNPARSEABLE");
  }

  const currentHead = info.headRefOid;
  if (info.headRefName !== pr.branch) return fail(`BRANCH_MISMATCH pr=${info.headRefName} pr.json=${pr.branch}`);
  if (info.state !== "OPEN") return fail(`PR_NOT_OPEN state=${info.state}`);
  if (info.baseRefName !== "main") return fail(`BASE_NOT_MAIN base=${info.baseRefName}`);
  if (typeof currentHead !== "string" || !/^[0-9a-f]{40}$/.test(currentHead)) return fail(`HEAD_INVALID head=${String(currentHead)}`);

  const src = process.env.EFK_GATE_REPO ?? run("git", ["remote", "get-url", "origin"], { deadline, stdio: "pipe" }).stdout.trim();
  if (!src) return fail("NO_CLONE_SOURCE no origin remote and EFK_GATE_REPO unset");

  rmSync(prDir, { recursive: true, force: true });
  rmSync(mainDir, { recursive: true, force: true });

  const clone = run("git", ["clone", "--quiet", "--branch", pr.branch, "--single-branch", src, prDir], { deadline, stdio: "pipe" });
  if (clone.timedOut) return fail("BASELINE_TIMEOUT clone pr branch timed out");
  if (clone.status !== 0) return fail(`CLONE_FAILED exit ${clone.status}`);

  const checkout = run("git", ["checkout", "--quiet", currentHead], { cwd: prDir, deadline, stdio: "pipe" });
  if (checkout.timedOut) return fail("BASELINE_TIMEOUT checkout pr head timed out");
  if (checkout.status !== 0) return fail(`CHECKOUT_FAILED head=${currentHead} exit ${checkout.status}`);

  const head = run("git", ["rev-parse", "HEAD"], { cwd: prDir, deadline, stdio: "pipe" });
  if (head.timedOut) return fail("BASELINE_TIMEOUT rev-parse pr head timed out");
  if (head.stdout.trim() !== currentHead) return fail(`CHECKOUT_HEAD_MISMATCH checkout=${head.stdout.trim()} expected=${currentHead}`);

  const fetchMain = run("git", ["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"], { cwd: prDir, deadline, stdio: "pipe" });
  if (fetchMain.timedOut) return fail("BASELINE_TIMEOUT fetch main timed out");
  if (fetchMain.status !== 0) return fail(`FETCH_MAIN_FAILED exit ${fetchMain.status}`);

  const mainShaRes = run("git", ["rev-parse", "origin/main"], { cwd: prDir, deadline, stdio: "pipe" });
  if (mainShaRes.timedOut || mainShaRes.status !== 0) return fail("BASELINE_TIMEOUT cannot resolve origin/main");
  const mainSha = mainShaRes.stdout.trim();

  const mergeTrial = run(
    "git",
    ["-c", "user.name=efk-gate", "-c", "user.email=efk-gate@localhost", "merge", "--no-commit", "--no-ff", "origin/main"],
    { cwd: prDir, deadline, stdio: "pipe" },
  );
  if (mergeTrial.timedOut) return fail("BASELINE_TIMEOUT merge trial timed out");
  if (mergeTrial.status !== 0) {
    const conflictsOut = run("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: prDir, deadline, stdio: "pipe" });
    const hasMergeHeadOnFailure = run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: prDir, deadline, stdio: "pipe" });
    if (hasMergeHeadOnFailure.status === 0) run("git", ["merge", "--abort"], { cwd: prDir, deadline, stdio: "pipe" });
    const conflicts = conflictsOut.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (conflicts.length > 0) return fail(`CONFLICTS_WITH_MAIN ${conflicts.join(",")}`);
    const exitCode = mergeTrial.status ?? -1;
    return fail(`MERGE_TRIAL_FAILED exit ${exitCode} ${firstLine(mergeTrial.stderr)}`.trim());
  }

  const hasMergeHead = run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: prDir, deadline, stdio: "pipe" });
  if (hasMergeHead.status === 0) {
    const abortMerge = run("git", ["merge", "--abort"], { cwd: prDir, deadline, stdio: "pipe" });
    if (abortMerge.timedOut) return fail("BASELINE_TIMEOUT merge abort timed out");
    if (abortMerge.status !== 0) return fail(`MERGE_ABORT_FAILED exit ${abortMerge.status}`);
  }

  const afterMergeHead = run("git", ["rev-parse", "HEAD"], { cwd: prDir, deadline, stdio: "pipe" });
  if (afterMergeHead.timedOut) return fail("BASELINE_TIMEOUT rev-parse after merge timed out");
  if (afterMergeHead.stdout.trim() !== currentHead) return fail(`HEAD_MOVED_DURING_TRIAL_MERGE head=${afterMergeHead.stdout.trim()} expected=${currentHead}`);

  const fd = logPath ? openSync(logPath, "a") : null;
  const runAndLog = (args: string[]): RunResult => {
    const r = run("bun", args, { cwd: prDir, deadline, stdio: ["ignore", "pipe", "pipe"] });
    if (fd !== null) {
      if (r.stdout) appendFileSync(fd, r.stdout);
      if (r.stderr) appendFileSync(fd, r.stderr);
    }
    return r;
  };

  const install = runAndLog(["install", "--frozen-lockfile"]);
  if (install.timedOut) {
    if (fd !== null) closeSync(fd);
    return fail("BASELINE_TIMEOUT bun install timed out");
  }
  if ((install.status ?? 1) !== 0) {
    if (fd !== null) closeSync(fd);
    log(`GATES_FAIL head=${currentHead} step=install exit ${install.status ?? 1}`);
    return 1;
  }

  const lint = runAndLog(["run", "lint"]);
  if (lint.timedOut) {
    if (fd !== null) closeSync(fd);
    return fail("BASELINE_TIMEOUT bun run lint timed out");
  }
  if ((lint.status ?? 1) !== 0) {
    if (fd !== null) closeSync(fd);
    log(`GATES_FAIL head=${currentHead} step=lint exit ${lint.status ?? 1}`);
    return 1;
  }

  const typecheck = runAndLog(["run", "typecheck"]);
  if (typecheck.timedOut) {
    if (fd !== null) closeSync(fd);
    return fail("BASELINE_TIMEOUT bun run typecheck timed out");
  }
  if ((typecheck.status ?? 1) !== 0) {
    if (fd !== null) closeSync(fd);
    log(`GATES_FAIL head=${currentHead} step=typecheck exit ${typecheck.status ?? 1}`);
    return 1;
  }

  const tests = runAndLog(["test"]);
  const testsOut = `${tests.stdout}${tests.stderr}`;
  if (tests.timedOut) {
    if (fd !== null) closeSync(fd);
    return fail("BASELINE_TIMEOUT bun test timed out");
  }

  const code = tests.status ?? 1;
  if (code === 0) {
    if (fd !== null) closeSync(fd);
    if (runDir) writeFileSync(join(runDir, "verified-head.json"), `${JSON.stringify({ head_sha: currentHead })}\n`);
    log(`GATES_PASS head=${currentHead}`);
    return 0;
  }

  const failedNames = parseFailNames(testsOut);
  if (failedNames.length === 0) {
    if (fd !== null) closeSync(fd);
    log(`GATES_FAIL head=${currentHead} step=test-no-fail-lines exit ${code}`);
    return 1;
  }

  const cloneMain = run("git", ["clone", "--quiet", src, mainDir], { deadline, stdio: "pipe" });
  if (cloneMain.timedOut || cloneMain.status !== 0) {
    if (fd !== null) closeSync(fd);
    log("BASELINE_TIMEOUT main clone timed out or failed");
    return 1;
  }

  const checkoutMain = run("git", ["checkout", "--quiet", mainSha], { cwd: mainDir, deadline, stdio: "pipe" });
  if (checkoutMain.timedOut || checkoutMain.status !== 0) {
    if (fd !== null) closeSync(fd);
    log("BASELINE_TIMEOUT main checkout timed out or failed");
    return 1;
  }

  const mainInstall = run("bun", ["install", "--frozen-lockfile"], { cwd: mainDir, deadline, stdio: ["ignore", "pipe", "pipe"] });
  if (fd !== null) {
    if (mainInstall.stdout) appendFileSync(fd, mainInstall.stdout);
    if (mainInstall.stderr) appendFileSync(fd, mainInstall.stderr);
  }
  if (mainInstall.timedOut) {
    if (fd !== null) closeSync(fd);
    log("BASELINE_TIMEOUT main bun install timed out");
    return 1;
  }
  if ((mainInstall.status ?? 1) !== 0) {
    if (fd !== null) closeSync(fd);
    log(`GATES_FAIL head=${currentHead} main=${mainSha} step=main-install exit ${mainInstall.status ?? 1}`);
    return 1;
  }

  const pattern = namesToPattern(failedNames);
  const mainTests = run("bun", ["test", "-t", pattern], { cwd: mainDir, deadline, stdio: ["ignore", "pipe", "pipe"] });
  const mainTestsOut = `${mainTests.stdout}${mainTests.stderr}`;
  if (fd !== null) {
    if (mainTests.stdout) appendFileSync(fd, mainTests.stdout);
    if (mainTests.stderr) appendFileSync(fd, mainTests.stderr);
    closeSync(fd);
  }
  if (mainTests.timedOut) {
    log(`BASELINE_TIMEOUT head=${currentHead} main=${mainSha} step=main-test`);
    return 1;
  }

  const mainFailed = new Set(parseFailNames(mainTestsOut));
  const reproduced = failedNames.every((name) => mainFailed.has(name));
  if (reproduced) {
    log(`BASELINE_RED main=${mainSha} tests=${failedNames.length}`);
    return 13;
  }

  log(`GATES_FAIL head=${currentHead} step=baseline-main-mismatch tests=${failedNames.length}`);
  return 1;
}

function runMain(): number {
  const tmpBase = process.env.TMPDIR ?? tmpdir();
  const prDir = join(tmpBase, `efk-gate-${runId}`);
  const mainDir = join(tmpBase, `efk-gate-main-${runId}`);
  let code = 1;
  try {
    code = runGate(prDir, mainDir);
  } catch (e) {
    log(`GATE_ERROR ${(e as Error).message}`);
  } finally {
    rmSync(prDir, { recursive: true, force: true });
    rmSync(mainDir, { recursive: true, force: true });
  }
  return code;
}

if (import.meta.main) {
  process.exit(runMain());
}
