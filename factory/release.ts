// Release hook: squash-merges the PR in pr.json iff its head equals head_sha and its base is main.
// Runs from the main checkout with EFK_RUN_ID set (efk release does this). Writes .factory/runs/<run>/release.log.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const run = process.env.EFK_RUN_ID;
if (!run) {
  process.stderr.write("EFK_RUN_ID is not set\n");
  process.exit(1);
}
const runDir = join(process.cwd(), ".factory", "runs", run);
mkdirSync(runDir, { recursive: true });
const log = (m: string): void => appendFileSync(join(runDir, "release.log"), `${new Date().toISOString()} ${m}\n`);
const refuse = (code: string, detail: string): never => {
  log(`REFUSED ${code} ${detail}`);
  process.exit(1);
};
const gh = (...args: string[]) => spawnSync("gh", args, { encoding: "utf8" });
const view = <T>(n: string, fields: string): T | null => {
  const r = gh("pr", "view", n, "--json", fields);
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    return null;
  }
};

let pr: { number?: unknown; head_sha?: unknown };
try {
  pr = JSON.parse(readFileSync(join(process.cwd(), ".factory", "artifacts", run, "pr.json"), "utf8")) as typeof pr;
} catch {
  pr = {};
}
if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || typeof pr.head_sha !== "string") refuse("PR_JSON_INVALID", "pr.json missing or malformed");
const n = String(pr.number);
const headSha = String(pr.head_sha);

const info = view<{ headRefOid?: string; baseRefName?: string; state?: string }>(n, "headRefOid,baseRefName,state");
if (!info) refuse("GH_VIEW_FAILED", `gh pr view ${n}`);
if (info?.headRefOid !== headSha) refuse("HEAD_SHA_MISMATCH", `pr=${info?.headRefOid} pr.json=${headSha}`);
if (info?.baseRefName !== "main") refuse("BASE_NOT_MAIN", `base=${info?.baseRefName}; wait for the parent to merge, then gh pr edit ${n} --base main`);
if (info?.state !== "OPEN") refuse("PR_NOT_OPEN", `state=${info?.state}`);

// --match-head-commit closes the window between the check above and the merge.
const merge = gh("pr", "merge", n, "--squash", "--delete-branch", "--match-head-commit", headSha);
// Local branch deletion can fail while the PR still merged (branch checked out in a worktree), so PR state decides.
const after = view<{ state?: string }>(n, "state");
if (after?.state !== "MERGED") refuse("NOT_MERGED", `merge exit ${merge.status}, state=${after?.state}`);
log(`MERGED pr=${n} head=${headSha}${merge.status === 0 ? "" : ` (gh merge exit ${merge.status}, PR is MERGED)`}`);
