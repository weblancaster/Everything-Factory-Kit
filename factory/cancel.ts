import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

type PrState = "OPEN" | "CLOSED" | "MERGED" | string;
type PrInfo = { number: number; branch: string | null; state: PrState };

const dryRun = process.argv.includes("--dry-run");
const reason = (process.env.EFK_CANCEL_REASON ?? "cancelled").trim() || "cancelled";
const artifactsRoot = process.env.EFK_ARTIFACTS_ROOT && process.env.EFK_ARTIFACTS_ROOT.trim() !== ""
  ? process.env.EFK_ARTIFACTS_ROOT
  : join(process.cwd(), ".factory", "artifacts");
const runIds = (process.env.EFK_RUN_IDS ?? "").split(/\s+/).map((x) => x.trim()).filter(Boolean);

const gh = (...args: string[]) => spawnSync("gh", args, { encoding: "utf8" });
const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8" });

const parseJson = <T>(txt: string, fallback: T): T => {
  try {
    return JSON.parse(txt) as T;
  } catch {
    return fallback;
  }
};

const auth = gh("auth", "status");
if (auth.status !== 0) {
  process.stderr.write("gh auth status failed\n");
  process.exit(1);
}

const byPr = new Map<number, { runId: string; branch: string | null }>();

for (const runId of runIds) {
  const prPath = join(artifactsRoot, runId, "pr.json");
  if (existsSync(prPath)) {
    const parsed = parseJson<{ number?: unknown; branch?: unknown }>(readFileSync(prPath, "utf8"), {});
    if (typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0) {
      byPr.set(parsed.number, { runId, branch: typeof parsed.branch === "string" ? parsed.branch : null });
    }
  }

  const listed = gh("pr", "list", "--state", "open", "--head", `efk/run-${runId}`, "--json", "number,headRefName");
  if (listed.status === 0) {
    const rows = parseJson<Array<{ number?: unknown; headRefName?: unknown }>>(listed.stdout, []);
    for (const row of rows) {
      if (typeof row.number !== "number" || !Number.isInteger(row.number) || row.number <= 0) continue;
      byPr.set(row.number, {
        runId,
        branch: typeof row.headRefName === "string" ? row.headRefName : null,
      });
    }
  }
}

const openBranches = new Set<string>();
const mergedBranches = new Set<string>();
const closedBranches = new Set<string>();
const closeComment = `Cancelled by efk: ${reason}`;
let failed = false;

for (const [number, meta] of byPr.entries()) {
  const view = gh("pr", "view", String(number), "--json", "state,headRefName");
  if (view.status !== 0) {
    console.log(JSON.stringify({ pr: number, action: "view_failed", run: meta.runId }));
    failed = true;
    continue;
  }
  const v = parseJson<{ state?: unknown; headRefName?: unknown }>(view.stdout, {});
  const state = typeof v.state === "string" ? v.state : "UNKNOWN";
  const branch = (typeof v.headRefName === "string" && v.headRefName.trim() !== "")
    ? v.headRefName
    : meta.branch;

  if (branch) {
    if (state === "OPEN") openBranches.add(branch);
    if (state === "MERGED") mergedBranches.add(branch);
    if (state === "CLOSED") closedBranches.add(branch);
  }

  if (state !== "OPEN") {
    console.log(JSON.stringify({ pr: number, run: meta.runId, state, action: "skip_close", branch }));
    continue;
  }

  if (dryRun) {
    console.log(JSON.stringify({ pr: number, run: meta.runId, state, action: "dry_close", branch, comment: closeComment }));
    continue;
  }

  const close = gh("pr", "close", String(number), "--comment", closeComment, "--delete-branch");
  if (close.status !== 0) {
    console.log(JSON.stringify({ pr: number, run: meta.runId, state, action: "close_failed", branch }));
    failed = true;
  } else {
    console.log(JSON.stringify({ pr: number, run: meta.runId, state, action: "closed", branch }));
  }
}

const deleted = new Set<string>();
for (const branch of closedBranches) {
  if (deleted.has(branch)) continue;
  if (branch === "main") continue;
  if (openBranches.has(branch)) continue;
  if (mergedBranches.has(branch)) continue;

  const remote = git("ls-remote", "--heads", "origin", branch);
  if (remote.status !== 0 || remote.stdout.trim() === "") continue;

  if (dryRun) {
    console.log(JSON.stringify({ branch, action: "dry_delete_branch" }));
    deleted.add(branch);
    continue;
  }

  const del = git("push", "origin", "--delete", branch);
  if (del.status !== 0) {
    console.log(JSON.stringify({ branch, action: "delete_branch_failed" }));
    failed = true;
  } else {
    console.log(JSON.stringify({ branch, action: "deleted_branch" }));
    deleted.add(branch);
  }
}

process.exit(failed ? 2 : 0);
