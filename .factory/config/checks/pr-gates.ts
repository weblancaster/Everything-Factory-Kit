// L1: exit 0 iff the PR in pr.json is OPEN on base main and a fresh clone at the PR's current head passes lint/typecheck/tests.
// Reserved exit code when verify.baseline_red=on: 13 means tests failed on this PR and the same failing test names also fail on origin/main.
// Env: EFK_ARTIFACTS_DIR, EFK_RUN_ID, EFK_RUN_DIR (set by efk), EFK_GATE_REPO (clone source; default: origin of cwd).
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const appendOutput = (out: string): void => {
  if (!out || !logPath) return;
  appendFileSync(logPath, out);
  if (!out.endsWith("\n")) appendFileSync(logPath, "\n");
};
const fail = (m: string): number => {
  log(m);
  return 1;
};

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

const stripAnsi = (s: string): string => s.replace(/\u001B\[[0-9;]*m/g, "");

const TIMING = /\s*\[[0-9.]+(?:ms|s)\]$/;

export function failingNamesFromOutput(output: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const cleaned = stripAnsi(output);
  const re = /^\s*\(fail\)\s+(.+?)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const name = (m[1] ?? "").trim().replace(TIMING, "");
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

const reEscape = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

export function failingNameToPattern(name: string): string {
  const bunJoined = name.replaceAll(" > ", " ");
  return `^${reEscape(bunJoined)}$`;
}

export function failingNamesToPattern(names: string[]): string {
  return names.map(failingNameToPattern).join("|");
}

class Deadline {
  constructor(readonly endMs: number) {}
  static fromEnv(): Deadline {
    const raw = process.env.EFK_GATE_DEADLINE_MS;
    const parsed = raw ? Number(raw) : NaN;
    const budget = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DEADLINE_MS;
    return new Deadline(Date.now() + budget);
  }
  remainingMs(): number {
    return this.endMs - Date.now();
  }
}

type RunResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

function runWithDeadline(cmd: string, args: string[], cwd: string, deadline: Deadline): RunResult | null {
  const remaining = deadline.remainingMs();
  if (remaining <= 0) return null;
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: remaining });
  const timedOut =
    r.error?.name === "TimeoutError" ||
    r.error?.message?.toLowerCase().includes("timed out") === true ||
    (r.status === null && r.signal === "SIGTERM") ||
    (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    timedOut,
  };
}

function runStep(step: string, cwd: string, deadline: Deadline): RunResult | null {
  return runWithDeadline("sh", ["-c", step], cwd, deadline);
}

function runGit(args: string[], cwd: string, deadline: Deadline): RunResult | null {
  return runWithDeadline("git", args, cwd, deadline);
}

function main(prDir: string, mainDir: string): number {
  const deadline = Deadline.fromEnv();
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

  rmSync(prDir, { recursive: true, force: true });
  rmSync(mainDir, { recursive: true, force: true });

  const clone = runGit(["clone", "--quiet", "--branch", pr.branch, "--single-branch", src, prDir], ".", deadline);
  if (!clone || clone.timedOut) return fail("GATES_TIMEOUT stage=clone");
  if (clone.status !== 0) return fail(`CLONE_FAILED exit ${clone.status}`);

  const checkout = runGit(["checkout", "--quiet", currentHead], prDir, deadline);
  if (!checkout || checkout.timedOut) return fail("GATES_TIMEOUT stage=checkout");
  if (checkout.status !== 0) return fail(`CHECKOUT_FAILED head=${currentHead} exit ${checkout.status}`);

  const head = runGit(["rev-parse", "HEAD"], prDir, deadline);
  if (!head || head.timedOut) return fail("GATES_TIMEOUT stage=rev-parse-head");
  if (head.stdout.trim() !== currentHead) return fail(`CHECKOUT_HEAD_MISMATCH checkout=${head.stdout.trim()} expected=${currentHead}`);

  const fetchMain = runGit(["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"], prDir, deadline);
  if (!fetchMain || fetchMain.timedOut) return fail("GATES_TIMEOUT stage=fetch-main");
  if (fetchMain.status !== 0) return fail(`FETCH_MAIN_FAILED exit ${fetchMain.status}`);

  const mainShaRes = runGit(["rev-parse", "refs/remotes/origin/main"], prDir, deadline);
  if (!mainShaRes || mainShaRes.timedOut) return fail("GATES_TIMEOUT stage=resolve-main");
  const mainSha = mainShaRes.stdout.trim();

  const mergeTrial = runGit(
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
    prDir,
    deadline,
  );
  if (!mergeTrial || mergeTrial.timedOut) return fail("GATES_TIMEOUT stage=merge-trial");
  if (mergeTrial.status !== 0) {
    const conflictsOut = runGit(["diff", "--name-only", "--diff-filter=U"], prDir, deadline);
    const hasMergeHeadOnFailure = runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], prDir, deadline);
    if (hasMergeHeadOnFailure && hasMergeHeadOnFailure.status === 0) runGit(["merge", "--abort"], prDir, deadline);
    const conflicts = (conflictsOut?.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    if (conflicts.length > 0) return fail(`CONFLICTS_WITH_MAIN ${conflicts.join(",")}`);
    const exitCode = mergeTrial.status ?? -1;
    const mergeStderr = mergeTrial.stderr.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? "";
    return fail(`MERGE_TRIAL_FAILED exit ${exitCode} ${mergeStderr}`.trim());
  }

  const hasMergeHead = runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], prDir, deadline);
  if (!hasMergeHead || hasMergeHead.timedOut) return fail("GATES_TIMEOUT stage=verify-merge-head");
  if (hasMergeHead.status === 0) {
    const abortMerge = runGit(["merge", "--abort"], prDir, deadline);
    if (!abortMerge || abortMerge.timedOut) return fail("GATES_TIMEOUT stage=merge-abort");
    if (abortMerge.status !== 0) return fail(`MERGE_ABORT_FAILED exit ${abortMerge.status}`);
  }

  const afterMergeHead = runGit(["rev-parse", "HEAD"], prDir, deadline);
  if (!afterMergeHead || afterMergeHead.timedOut) return fail("GATES_TIMEOUT stage=post-merge-head");
  if (afterMergeHead.stdout.trim() !== currentHead) return fail(`HEAD_MOVED_DURING_TRIAL_MERGE head=${afterMergeHead.stdout.trim()} expected=${currentHead}`);

  const installLintType = runStep("bun install --frozen-lockfile && bun run lint && bun run typecheck", prDir, deadline);
  if (!installLintType || installLintType.timedOut) return fail("GATES_TIMEOUT stage=pre-test");
  appendOutput(installLintType.stdout);
  appendOutput(installLintType.stderr);
  if ((installLintType.status ?? 1) !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${installLintType.status ?? 1}`);
    return 1;
  }

  const prTest = runWithDeadline("bun", ["test"], prDir, deadline);
  if (!prTest || prTest.timedOut) return fail("GATES_TIMEOUT stage=pr-test");
  appendOutput(prTest.stdout);
  appendOutput(prTest.stderr);

  const prTestCode = prTest.status ?? 1;
  if (prTestCode === 0) {
    if (runDir) writeFileSync(join(runDir, "verified-head.json"), `${JSON.stringify({ head_sha: currentHead })}\n`);
    log(`GATES_PASS head=${currentHead}`);
    return 0;
  }

  const failingNames = failingNamesFromOutput(`${prTest.stdout}\n${prTest.stderr}`);
  if (failingNames.length === 0) {
    log(`GATES_FAIL head=${currentHead} exit ${prTestCode}`);
    return 1;
  }

  const cloneMain = runGit(["clone", "--quiet", src, mainDir], ".", deadline);
  if (!cloneMain || cloneMain.timedOut) {
    log("BASELINE_TIMEOUT stage=clone-main");
    return 1;
  }
  if (cloneMain.status !== 0) return fail(`CLONE_MAIN_FAILED exit ${cloneMain.status}`);

  const checkoutMain = runGit(["checkout", "--quiet", mainSha], mainDir, deadline);
  if (!checkoutMain || checkoutMain.timedOut) {
    log("BASELINE_TIMEOUT stage=checkout-main");
    return 1;
  }
  if (checkoutMain.status !== 0) return fail(`CHECKOUT_MAIN_FAILED sha=${mainSha} exit ${checkoutMain.status}`);

  const mainInstall = runStep("bun install --frozen-lockfile", mainDir, deadline);
  if (!mainInstall || mainInstall.timedOut) {
    log("BASELINE_TIMEOUT stage=main-install");
    return 1;
  }
  appendOutput(mainInstall.stdout);
  appendOutput(mainInstall.stderr);
  if ((mainInstall.status ?? 1) !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${mainInstall.status ?? 1}`);
    return 1;
  }

  const pattern = failingNamesToPattern(failingNames);
  const mainTest = runWithDeadline("bun", ["test", "-t", pattern], mainDir, deadline);
  if (!mainTest || mainTest.timedOut) {
    log("BASELINE_TIMEOUT stage=main-test");
    return 1;
  }
  appendOutput(mainTest.stdout);
  appendOutput(mainTest.stderr);

  const mainFailSet = new Set(failingNamesFromOutput(`${mainTest.stdout}\n${mainTest.stderr}`));
  const reproduced = failingNames.every((name) => mainFailSet.has(name));
  if (reproduced) {
    log(`BASELINE_RED main=${mainSha} tests=${failingNames.length}`);
    return 13;
  }

  log(`GATES_FAIL head=${currentHead} exit ${prTestCode}`);
  return 1;
}

if (import.meta.main) {
  const prDir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-${runId}`);
  const mainDir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-main-${runId}`);
  let code = 1;
  try {
    code = main(prDir, mainDir);
  } catch (e) {
    log(`GATE_ERROR ${(e as Error).message}`);
  } finally {
    rmSync(prDir, { recursive: true, force: true });
    rmSync(mainDir, { recursive: true, force: true });
  }
  process.exit(code);
}
