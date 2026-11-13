// L1: exit 0 iff the PR in pr.json is OPEN on base main and a fresh clone at the PR's current head passes lint/typecheck/test.
// Reserved exit code when verify.baseline_red is on: 13 = PR test failures were reproduced on main.
// Env: EFK_ARTIFACTS_DIR, EFK_RUN_ID, EFK_RUN_DIR (set by efk), EFK_GATE_REPO (clone source; default: origin of cwd).
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_DEADLINE_MS = 880_000; // keep under efk's 900s check timeout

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

const parseDeadlineMs = (): number => {
  const raw = process.env.EFK_GATE_DEADLINE_MS;
  if (!raw) return DEFAULT_DEADLINE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_DEADLINE_MS;
};
const deadlineAt = Date.now() + parseDeadlineMs();
const remainingMs = (): number => deadlineAt - Date.now();

const escapeRegex = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

export function nameToPattern(name: string): string {
  // bun -t matches names as "describe test" not "describe > test"
  const normalized = name.replace(/\s*>\s*/g, " ");
  return `^${escapeRegex(normalized)}$`;
}

export function namesToPattern(names: string[]): string {
  return names.map(nameToPattern).join("|");
}

export function extractFailNames(output: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "");
    const m = /^\s*\(fail\)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = (m[1] ?? "").replace(/\s+\[[^\]]+\]\s*$/, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

type StepResult = { status: number; timedOut: boolean; stdout: string; stderr: string };

function runStep(cmd: string, args: string[], cwd: string, opts: { capture?: boolean; appendOutputToLog?: boolean } = {}): StepResult | null {
  const left = remainingMs();
  if (left <= 0) return null;

  const r: SpawnSyncReturns<string> = spawnSync(cmd, args, {
    cwd,
    timeout: left,
    encoding: "utf8",
    stdio: opts.capture ? "pipe" : "inherit",
  });

  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const stdout = opts.capture ? (r.stdout ?? "") : "";
  const stderr = opts.capture ? (r.stderr ?? "") : "";

  if (opts.capture && opts.appendOutputToLog && logPath) {
    if (stdout) appendFileSync(logPath, stdout);
    if (stderr) appendFileSync(logPath, stderr);
  }

  return { status: r.status ?? 1, timedOut, stdout, stderr };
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

function baselineDecision(prFailNames: string[], mainOutput: string): boolean {
  const mainFails = new Set(extractFailNames(mainOutput));
  return prFailNames.every((n) => mainFails.has(n));
}

function runMainRepro(src: string, mainSha: string, prFailNames: string[], mainDir: string): number {
  if (remainingMs() <= 0) {
    log(`BASELINE_TIMEOUT main=${mainSha} tests=${prFailNames.length}`);
    return 1;
  }

  rmSync(mainDir, { recursive: true, force: true });
  const clone = runStep("git", ["clone", "--quiet", src, mainDir], process.cwd());
  if (!clone || clone.timedOut) {
    log(`BASELINE_TIMEOUT main=${mainSha} tests=${prFailNames.length}`);
    return 1;
  }
  if (clone.status !== 0) return 1;

  const checkout = runStep("git", ["checkout", "--quiet", mainSha], mainDir);
  if (!checkout || checkout.timedOut) {
    log(`BASELINE_TIMEOUT main=${mainSha} tests=${prFailNames.length}`);
    return 1;
  }
  if (checkout.status !== 0) return 1;

  const install = runStep("bun", ["install", "--frozen-lockfile"], mainDir);
  if (!install || install.timedOut) {
    log(`BASELINE_TIMEOUT main=${mainSha} tests=${prFailNames.length}`);
    return 1;
  }
  if (install.status !== 0) return 1;

  const pattern = namesToPattern(prFailNames);
  const test = runStep("bun", ["test", "-t", pattern], mainDir, { capture: true, appendOutputToLog: true });
  if (!test || test.timedOut) {
    log(`BASELINE_TIMEOUT main=${mainSha} tests=${prFailNames.length}`);
    return 1;
  }

  const reproduced = baselineDecision(prFailNames, `${test.stdout}${test.stderr}`);
  if (reproduced) {
    log(`BASELINE_RED main=${mainSha} tests=${prFailNames.length}`);
    return 13;
  }
  return 1;
}

function main(dir: string): number {
  const pr = readPr();
  if (!pr) return fail("PR_JSON_INVALID pr.json missing or not {number>0, branch(non-blank, not main), head_sha(40 lowercase hex)}");

  const view = spawnSync("gh", ["pr", "view", String(pr.number), "--json", "headRefOid,headRefName,baseRefName,state"], { encoding: "utf8" });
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

  const src = process.env.EFK_GATE_REPO ?? spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).stdout.trim();
  if (!src) return fail("NO_CLONE_SOURCE no origin remote and EFK_GATE_REPO unset");

  rmSync(dir, { recursive: true, force: true });
  const clone = runStep("git", ["clone", "--quiet", "--branch", pr.branch, "--single-branch", src, dir], process.cwd());
  if (!clone) return fail("GATES_FAIL deadline exhausted before clone");
  if (clone.timedOut) return fail("GATES_FAIL deadline exceeded during clone");
  if (clone.status !== 0) return fail(`CLONE_FAILED exit ${clone.status}`);

  const checkout = runStep("git", ["checkout", "--quiet", currentHead], dir);
  if (!checkout) return fail("GATES_FAIL deadline exhausted before checkout");
  if (checkout.timedOut) return fail("GATES_FAIL deadline exceeded during checkout");
  if (checkout.status !== 0) return fail(`CHECKOUT_FAILED head=${currentHead} exit ${checkout.status}`);

  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (head !== currentHead) return fail(`CHECKOUT_HEAD_MISMATCH checkout=${head} expected=${currentHead}`);

  const fetchMain = runStep("git", ["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"], dir);
  if (!fetchMain) return fail("GATES_FAIL deadline exhausted before fetch");
  if (fetchMain.timedOut) return fail("GATES_FAIL deadline exceeded during fetch main");
  if (fetchMain.status !== 0) return fail(`FETCH_MAIN_FAILED exit ${fetchMain.status}`);

  const mergeTrial = runStep(
    "git",
    [
      "-c",
      "user.name=efk-gate",
      "-c",
      "user.email=efk-gate@localhost",
      "merge",
      "--no-commit",
      "--no-ff",
      "origin/main",
    ],
    dir,
    { capture: true },
  );
  if (!mergeTrial) return fail("GATES_FAIL deadline exhausted before merge trial");
  if (mergeTrial.timedOut) return fail("GATES_FAIL deadline exceeded during merge trial");
  if (mergeTrial.status !== 0) {
    const conflictsOut = spawnSync("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: dir, encoding: "utf8" }).stdout;
    const hasMergeHeadOnFailure = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
    if (hasMergeHeadOnFailure.status === 0) spawnSync("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    const conflicts = conflictsOut.split("\n").map((s) => s.trim()).filter(Boolean);
    if (conflicts.length > 0) return fail(`CONFLICTS_WITH_MAIN ${conflicts.join(",")}`);
    const exitCode = mergeTrial.status;
    return fail(`MERGE_TRIAL_FAILED exit ${exitCode} ${firstLine(mergeTrial.stderr)}`.trim());
  }

  const hasMergeHead = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
  if (hasMergeHead.status === 0) {
    const abortMerge = spawnSync("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    if (abortMerge.status !== 0) return fail(`MERGE_ABORT_FAILED exit ${abortMerge.status}`);
  }

  const afterMergeHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (afterMergeHead !== currentHead) return fail(`HEAD_MOVED_DURING_TRIAL_MERGE head=${afterMergeHead} expected=${currentHead}`);

  const install = runStep("bun", ["install", "--frozen-lockfile"], dir);
  if (!install) return fail("GATES_FAIL deadline exhausted before bun install");
  if (install.timedOut) return fail("GATES_FAIL deadline exceeded during bun install");
  if (install.status !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${install.status}`);
    return 1;
  }

  const lint = runStep("bun", ["run", "lint"], dir);
  if (!lint) return fail("GATES_FAIL deadline exhausted before lint");
  if (lint.timedOut) return fail("GATES_FAIL deadline exceeded during lint");
  if (lint.status !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${lint.status}`);
    return 1;
  }

  const typecheck = runStep("bun", ["run", "typecheck"], dir);
  if (!typecheck) return fail("GATES_FAIL deadline exhausted before typecheck");
  if (typecheck.timedOut) return fail("GATES_FAIL deadline exceeded during typecheck");
  if (typecheck.status !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${typecheck.status}`);
    return 1;
  }

  const fd = logPath ? openSync(logPath, "a") : null;
  const test = spawnSync("bun", ["test"], {
    cwd: dir,
    timeout: Math.max(1, remainingMs()),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (fd !== null) closeSync(fd);
  const testTimedOut = (test.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const testStdout = test.stdout ?? "";
  const testStderr = test.stderr ?? "";
  if (logPath) {
    if (testStdout) appendFileSync(logPath, testStdout);
    if (testStderr) appendFileSync(logPath, testStderr);
  }

  const testCode = testTimedOut ? 124 : (test.status ?? 1);
  if (testCode === 0 && runDir) {
    writeFileSync(join(runDir, "verified-head.json"), `${JSON.stringify({ head_sha: currentHead })}\n`);
    log(`GATES_PASS head=${currentHead}`);
    return 0;
  }

  if (testTimedOut || remainingMs() <= 0) {
    log(`GATES_FAIL head=${currentHead} exit ${testCode}`);
    return 1;
  }

  const prFailNames = extractFailNames(`${testStdout}${testStderr}`);
  if (prFailNames.length === 0) {
    log(`GATES_FAIL head=${currentHead} exit ${testCode}`);
    return 1;
  }

  const baselineRedMode = (process.env.EFK_VERIFY_BASELINE_RED ?? "off") === "on";
  if (!baselineRedMode) {
    log(`GATES_FAIL head=${currentHead} exit ${testCode}`);
    return 1;
  }

  const mainSha = spawnSync("git", ["rev-parse", "origin/main"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(mainSha)) {
    log(`GATES_FAIL head=${currentHead} exit ${testCode}`);
    return 1;
  }

  const baselineCode = runMainRepro(src, mainSha, prFailNames, `${dir}-main`);
  if (baselineCode === 13) return 13;

  log(`GATES_FAIL head=${currentHead} exit ${testCode}`);
  return 1;
}

if (import.meta.main) {
  const dir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-${runId}`);
  const mainDir = `${dir}-main`;
  let code = 1;
  try {
    code = main(dir);
  } catch (e) {
    log(`GATE_ERROR ${(e as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(mainDir, { recursive: true, force: true });
  }
  process.exit(code);
}
