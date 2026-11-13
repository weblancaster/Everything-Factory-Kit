// L1: exit 0 iff the PR in pr.json is OPEN on base main and a fresh clone at the PR's current head passes lint, typecheck and test.
// Env: EFK_ARTIFACTS_DIR, EFK_RUN_ID, EFK_RUN_DIR (set by efk), EFK_GATE_REPO (clone source; default: origin of cwd).
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEADLINE_MS_DEFAULT = 880_000;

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

const configuredDeadlineMs = Number(process.env.EFK_GATE_DEADLINE_MS ?? "");
const deadlineMs = Number.isFinite(configuredDeadlineMs) && configuredDeadlineMs > 0 ? configuredDeadlineMs : DEADLINE_MS_DEFAULT;
const deadlineAt = Date.now() + deadlineMs;

function remainingMs(): number {
  return deadlineAt - Date.now();
}

type CmdResult = ReturnType<typeof spawnSync>;

const asText = (v: string | Buffer | null | undefined): string => (typeof v === "string" ? v : (v?.toString() ?? ""));

function withDeadline(cmd: string, args: string[], opts: { cwd?: string; encoding?: BufferEncoding }): CmdResult | null {
  const remaining = remainingMs();
  if (remaining <= 0) return null;
  const r = spawnSync(cmd, args, { ...opts, timeout: remaining });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return null;
  return r;
}

function appendCapturedOutput(r: CmdResult): void {
  if (!logPath) return;
  const stdout = asText(r.stdout);
  const stderr = asText(r.stderr);
  if (stdout) appendFileSync(logPath, stdout);
  if (stderr) appendFileSync(logPath, stderr);
}

const FAIL_LINE_RE = /^\s*\(fail\)\s+(.+?)\s*$/;

export function extractFailNames(output: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const m = FAIL_LINE_RE.exec(rawLine);
    if (!m) continue;
    const name = m[1]?.trim() ?? "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

export function failNameToPattern(name: string): string {
  return `^${escapeRegExp(name.split(" > ").join(" "))}$`;
}

export function failNamesToPattern(names: string[]): string {
  return names.map(failNameToPattern).join("|");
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

function runStep(cwd: string, cmd: string): { ok: boolean; code: number | null } {
  const fd = logPath ? openSync(logPath, "a") : null;
  try {
    const r = withDeadline("sh", ["-c", cmd], { cwd, encoding: "utf8" });
    if (!r) return { ok: false, code: null };
    if (fd !== null) {
      const stdout = asText(r.stdout);
      const stderr = asText(r.stderr);
      if (stdout) appendFileSync(logPath!, stdout);
      if (stderr) appendFileSync(logPath!, stderr);
    }
    const code = r.status;
    return { ok: code === 0, code };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function runBunTestCapture(cwd: string, extraArgs: string[] = []): CmdResult | null {
  return withDeadline("bun", ["test", ...extraArgs], { cwd, encoding: "utf8" });
}

function main(dir: string, mainDir: string): number {
  const pr = readPr();
  if (!pr) return fail("PR_JSON_INVALID pr.json missing or not {number>0, branch(non-blank, not main), head_sha(40 lowercase hex)}");

  const view = withDeadline("gh", ["pr", "view", String(pr.number), "--json", "headRefOid,headRefName,baseRefName,state"], { encoding: "utf8" });
  if (!view) return fail("GATES_FAIL deadline exceeded before gh pr view");
  if (view.status !== 0) return fail(`GH_VIEW_FAILED exit ${view.status}`);
  let info: { headRefOid?: string; headRefName?: string; baseRefName?: string; state?: string };
  try {
    info = JSON.parse(asText(view.stdout)) as typeof info;
  } catch {
    return fail("GH_VIEW_UNPARSEABLE");
  }
  const currentHead = info.headRefOid;
  if (info.headRefName !== pr.branch) return fail(`BRANCH_MISMATCH pr=${info.headRefName} pr.json=${pr.branch}`);
  if (info.state !== "OPEN") return fail(`PR_NOT_OPEN state=${info.state}`);
  if (info.baseRefName !== "main") return fail(`BASE_NOT_MAIN base=${info.baseRefName}`);
  if (typeof currentHead !== "string" || !/^[0-9a-f]{40}$/.test(currentHead)) return fail(`HEAD_INVALID head=${String(currentHead)}`);

  const origin = withDeadline("git", ["remote", "get-url", "origin"], { encoding: "utf8" });
  const src = process.env.EFK_GATE_REPO ?? asText(origin?.stdout).trim();
  if (!src) return fail("NO_CLONE_SOURCE no origin remote and EFK_GATE_REPO unset");

  rmSync(dir, { recursive: true, force: true });
  rmSync(mainDir, { recursive: true, force: true });

  const clone = withDeadline("git", ["clone", "--quiet", "--branch", pr.branch, "--single-branch", src, dir], { encoding: "utf8" });
  if (!clone) return fail("GATES_FAIL deadline exceeded before clone");
  if (clone.status !== 0) return fail(`CLONE_FAILED exit ${clone.status}`);

  const checkout = withDeadline("git", ["checkout", "--quiet", currentHead], { cwd: dir, encoding: "utf8" });
  if (!checkout) return fail("GATES_FAIL deadline exceeded before checkout");
  if (checkout.status !== 0) return fail(`CHECKOUT_FAILED head=${currentHead} exit ${checkout.status}`);
  const head = asText(withDeadline("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" })?.stdout).trim();
  if (head !== currentHead) return fail(`CHECKOUT_HEAD_MISMATCH checkout=${head} expected=${currentHead}`);

  const fetchMain = withDeadline("git", ["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"], { cwd: dir, encoding: "utf8" });
  if (!fetchMain) return fail("GATES_FAIL deadline exceeded before fetch main");
  if (fetchMain.status !== 0) return fail(`FETCH_MAIN_FAILED exit ${fetchMain.status}`);
  const mainHead = asText(withDeadline("git", ["rev-parse", "origin/main"], { cwd: dir, encoding: "utf8" })?.stdout).trim();
  if (!/^[0-9a-f]{40}$/.test(mainHead)) return fail("FETCH_MAIN_FAILED could not resolve origin/main");

  const mergeTrial = withDeadline(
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
    { cwd: dir, encoding: "utf8" },
  );
  if (!mergeTrial) return fail("GATES_FAIL deadline exceeded before merge trial");
  if (mergeTrial.status !== 0) {
    const conflictsOut = asText(withDeadline("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: dir, encoding: "utf8" })?.stdout);
    const hasMergeHeadOnFailure = withDeadline("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
    if (hasMergeHeadOnFailure?.status === 0) withDeadline("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    const conflicts = conflictsOut.split("\n").map((s) => s.trim()).filter(Boolean);
    if (conflicts.length > 0) return fail(`CONFLICTS_WITH_MAIN ${conflicts.join(",")}`);
    const exitCode = mergeTrial.status ?? -1;
    return fail(`MERGE_TRIAL_FAILED exit ${exitCode} ${firstLine(asText(mergeTrial.stderr))}`.trim());
  }

  const hasMergeHead = withDeadline("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
  if (hasMergeHead?.status === 0) {
    const abortMerge = withDeadline("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    if (!abortMerge) return fail("GATES_FAIL deadline exceeded before merge abort");
    if (abortMerge.status !== 0) return fail(`MERGE_ABORT_FAILED exit ${abortMerge.status}`);
  }

  const afterMergeHead = asText(withDeadline("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" })?.stdout).trim();
  if (afterMergeHead !== currentHead) return fail(`HEAD_MOVED_DURING_TRIAL_MERGE head=${afterMergeHead} expected=${currentHead}`);

  const setup = runStep(dir, "bun install --frozen-lockfile && bun run lint && bun run typecheck");
  if (!setup.ok) {
    log(`GATES_FAIL head=${currentHead} exit ${setup.code ?? 1}`);
    return 1;
  }

  const prTest = runBunTestCapture(dir);
  if (!prTest) {
    log("BASELINE_TIMEOUT step=pr-test");
    log(`GATES_FAIL head=${currentHead} exit 1`);
    return 1;
  }
  appendCapturedOutput(prTest);
  const prTestOutput = `${asText(prTest.stdout)}${asText(prTest.stderr)}`;
  const prFailNames = extractFailNames(prTestOutput);

  if ((prTest.status ?? 1) === 0) {
    if (runDir) writeFileSync(join(runDir, "verified-head.json"), `${JSON.stringify({ head_sha: currentHead })}\n`);
    log(`GATES_PASS head=${currentHead}`);
    return 0;
  }

  if (prFailNames.length === 0) {
    log(`GATES_FAIL head=${currentHead} exit ${prTest.status ?? 1}`);
    return 1;
  }

  const cloneMain = withDeadline("git", ["clone", "--quiet", src, mainDir], { encoding: "utf8" });
  if (!cloneMain) {
    log("BASELINE_TIMEOUT step=main-clone");
    log(`GATES_FAIL head=${currentHead} exit 1`);
    return 1;
  }
  if (cloneMain.status !== 0) {
    log(`GATES_FAIL head=${currentHead} exit ${cloneMain.status}`);
    return 1;
  }

  const checkoutMain = withDeadline("git", ["checkout", "--quiet", mainHead], { cwd: mainDir, encoding: "utf8" });
  if (!checkoutMain || checkoutMain.status !== 0) {
    if (!checkoutMain) log("BASELINE_TIMEOUT step=main-checkout");
    log(`GATES_FAIL head=${currentHead} exit ${checkoutMain?.status ?? 1}`);
    return 1;
  }

  const mainSetup = runStep(mainDir, "bun install --frozen-lockfile");
  if (!mainSetup.ok) {
    if (mainSetup.code === null) log("BASELINE_TIMEOUT step=main-install");
    log(`GATES_FAIL head=${currentHead} exit ${mainSetup.code ?? 1}`);
    return 1;
  }

  const pattern = failNamesToPattern(prFailNames);
  const mainTest = runBunTestCapture(mainDir, ["-t", pattern]);
  if (!mainTest) {
    log("BASELINE_TIMEOUT step=main-test");
    log(`GATES_FAIL head=${currentHead} exit 1`);
    return 1;
  }
  appendCapturedOutput(mainTest);
  const mainFailNames = new Set(extractFailNames(`${asText(mainTest.stdout)}${asText(mainTest.stderr)}`));
  const allReproduced = prFailNames.every((name) => mainFailNames.has(name));

  if (allReproduced) {
    log(`BASELINE_RED main=${mainHead} tests=${prFailNames.length}`);
    return 13;
  }

  log(`GATES_FAIL head=${currentHead} exit ${prTest.status ?? 1}`);
  return 1;
}

if (import.meta.main) {
  const dir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-${runId}`);
  const mainDir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-main-${runId}`);
  let code = 1;
  try {
    code = main(dir, mainDir);
  } catch (e) {
    log(`GATE_ERROR ${(e as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(mainDir, { recursive: true, force: true });
  }
  process.exit(code);
}
