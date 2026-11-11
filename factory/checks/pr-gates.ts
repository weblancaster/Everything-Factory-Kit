// L1: exit 0 iff the PR in pr.json is OPEN on base main and a fresh clone at the PR's current head passes lint, typecheck and test.
// Env: EFK_ARTIFACTS_DIR, EFK_RUN_ID, EFK_RUN_DIR (set by efk), EFK_GATE_REPO (clone source; default: origin of cwd).
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STEPS = "bun install --frozen-lockfile && bun run lint && bun run typecheck && bun test";
const STEP_TIMEOUT_MS = 840_000; // under the 900s check timeout so cleanup still runs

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
  const clone = spawnSync("git", ["clone", "--quiet", "--branch", pr.branch, "--single-branch", src, dir], { encoding: "utf8" });
  if (clone.status !== 0) return fail(`CLONE_FAILED exit ${clone.status}`);

  const checkout = spawnSync("git", ["checkout", "--quiet", currentHead], { cwd: dir, encoding: "utf8" });
  if (checkout.status !== 0) return fail(`CHECKOUT_FAILED head=${currentHead} exit ${checkout.status}`);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (head !== currentHead) return fail(`CHECKOUT_HEAD_MISMATCH checkout=${head} expected=${currentHead}`);

  const fetchMain = spawnSync("git", ["fetch", "--quiet", "origin", "main:refs/remotes/origin/main"], { cwd: dir, encoding: "utf8" });
  if (fetchMain.status !== 0) return fail(`FETCH_MAIN_FAILED exit ${fetchMain.status}`);

  const mergeTrial = spawnSync(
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
  if (mergeTrial.status !== 0) {
    const conflictsOut = spawnSync("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: dir, encoding: "utf8" }).stdout;
    const hasMergeHeadOnFailure = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
    if (hasMergeHeadOnFailure.status === 0) spawnSync("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    const conflicts = conflictsOut.split("\n").map((s) => s.trim()).filter(Boolean);
    if (conflicts.length > 0) return fail(`CONFLICTS_WITH_MAIN ${conflicts.join(",")}`);
    const exitCode = mergeTrial.status ?? -1;
    return fail(`MERGE_TRIAL_FAILED exit ${exitCode} ${firstLine(mergeTrial.stderr)}`.trim());
  }

  const hasMergeHead = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, encoding: "utf8" });
  if (hasMergeHead.status === 0) {
    const abortMerge = spawnSync("git", ["merge", "--abort"], { cwd: dir, encoding: "utf8" });
    if (abortMerge.status !== 0) return fail(`MERGE_ABORT_FAILED exit ${abortMerge.status}`);
  }

  const afterMergeHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (afterMergeHead !== currentHead) return fail(`HEAD_MOVED_DURING_TRIAL_MERGE head=${afterMergeHead} expected=${currentHead}`);

  const fd = logPath ? openSync(logPath, "a") : null;
  const r = spawnSync("sh", ["-c", STEPS], { cwd: dir, timeout: STEP_TIMEOUT_MS, stdio: ["ignore", fd ?? "ignore", fd ?? "ignore"] });
  if (fd !== null) closeSync(fd);
  const code = r.status ?? 1;
  if (code === 0 && runDir) {
    writeFileSync(join(runDir, "verified-head.json"), `${JSON.stringify({ head_sha: currentHead })}\n`);
  }
  log(code === 0 ? `GATES_PASS head=${currentHead}` : `GATES_FAIL head=${currentHead} exit ${code}`);
  return code === 0 ? 0 : 1;
}

const dir = join(process.env.TMPDIR ?? tmpdir(), `efk-gate-${runId}`);
let code = 1;
try {
  code = main(dir);
} catch (e) {
  log(`GATE_ERROR ${(e as Error).message}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
