// Release hook: resolves release outcome for the PR in pr.json.
// Exit codes: 0 merged now, 10 already merged, 11 head moved since verify, 12 conflicts with base, 1 refused/failed.
// Runs from the main checkout with EFK_RUN_ID set (efk release does this). Writes .factory/runs/<run>/release.log.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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

const resolveFeedDir = (): string => {
  const explicit = process.env.EFK_UPDATE_FEED;
  if (explicit && explicit.trim() !== "") return explicit;
  const home = process.env.HOME ?? "";
  return join(home, ".efk", "updates");
};

const maybeSpawnPublisher = () => {
  if (process.env.EFK_NO_PUBLISH) {
    log("PUBLISH_SKIPPED NO_PUBLISH_ENV");
    return;
  }
  const feed = resolveFeedDir();
  if (!existsSync(join(feed, "enabled"))) {
    log("PUBLISH_SKIPPED NOT_ENABLED");
    return;
  }
  const script = join(process.cwd(), "desktop", "scripts", "publish-local.ts");
  if (!existsSync(script)) {
    log("PUBLISH_SKIPPED NO_SCRIPT");
    return;
  }

  const childEnv = { ...process.env };
  delete childEnv.EFK_NO_PUBLISH;
  const outLog = join(feed, "publish.log");
  try {
    const child = spawn("bun", [script], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      env: childEnv,
    });
    child.unref();
    log(`PUBLISH_SPAWNED pid=${child.pid}`);
    appendFileSync(outLog, `${new Date().toISOString()} spawn pid=${child.pid}\n`);
  } catch (err) {
    log(`PUBLISH_SKIPPED SPAWN_FAILED ${String(err)}`);
  }
};
const sleep = (ms: number) => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};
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
if (
  typeof pr.number !== "number" ||
  !Number.isInteger(pr.number) ||
  typeof pr.head_sha !== "string" ||
  !/^[0-9a-f]{40}$/.test(pr.head_sha)
) {
  refuse("PR_JSON_INVALID", "pr.json missing or malformed");
}
const n = String(pr.number);
const initialHead = String(pr.head_sha);

const verifiedPath = join(runDir, "verified-head.json");
let verifiedHead = initialHead;
if (existsSync(verifiedPath)) {
  let parsed: { head_sha?: unknown } = {};
  try {
    parsed = JSON.parse(readFileSync(verifiedPath, "utf8")) as typeof parsed;
  } catch {
    refuse("VERIFIED_HEAD_INVALID", `invalid JSON at ${verifiedPath}`);
  }
  if (typeof parsed.head_sha !== "string" || !/^[0-9a-f]{40}$/.test(parsed.head_sha)) {
    refuse("VERIFIED_HEAD_INVALID", `${verifiedPath} must be {head_sha: 40 hex}`);
  }
  verifiedHead = parsed.head_sha;
}

const info = view<{ headRefOid?: string; baseRefName?: string; state?: string; mergeCommit?: { oid?: string } | null }>(n, "headRefOid,baseRefName,state,mergeCommit");
if (!info) refuse("GH_VIEW_FAILED", `gh pr view ${n}`);

const taskId = process.env.EFK_TASK_ID;
const closeSuperseded = () => {
  if (!taskId) return;
  try {
    const scriptPath = join(process.cwd(), "factory", "close-superseded.ts");
    if (!existsSync(scriptPath)) return;
    const res = spawnSync("bun", [scriptPath, "--task", taskId], { encoding: "utf8" });
    const output = (res.stdout ?? "") + (res.stderr ?? "");
    if (output.trim()) {
      for (const line of output.trim().split("\n")) {
        if (line.trim()) log(`CLOSE_SUPERSEDED ${line.trim()}`);
      }
    }
  } catch (err) {
    log(`CLOSE_SUPERSEDED_ERROR ${String(err)}`);
  }
};

const headRefOid = info.headRefOid ?? "";
if (info.state === "MERGED") {
  log(`ALREADY_MERGED pr=${n} mergeCommit=${info.mergeCommit?.oid ?? "null"} headRefOid=${headRefOid} verified_head=${verifiedHead}`);
  closeSuperseded();
  process.exit(10);
}
if (info.state !== "OPEN") refuse("PR_NOT_OPEN", `state=${info.state}`);
if (info.baseRefName !== "main") refuse("BASE_NOT_MAIN", `base=${info.baseRefName}; wait for the parent to merge, then gh pr edit ${n} --base main`);
if (headRefOid !== verifiedHead) {
  log(`HEAD_MOVED pr=${n} current_head=${headRefOid} verified_head=${verifiedHead}`);
  process.exit(11);
}

let mergeableInfo: { mergeable?: string } | null = view<{ mergeable?: string }>(n, "mergeable");
for (let attempt = 0; attempt < 5 && mergeableInfo?.mergeable === "UNKNOWN"; attempt++) {
  sleep(3000);
  mergeableInfo = view<{ mergeable?: string }>(n, "mergeable");
}
if (mergeableInfo?.mergeable === "CONFLICTING") {
  log(`CONFLICT pr=${n} head=${headRefOid}`);
  process.exit(12);
}

// --match-head-commit closes the window between the check above and the merge.
const merge = gh("pr", "merge", n, "--squash", "--delete-branch", "--match-head-commit", verifiedHead);
// Local branch deletion can fail while the PR still merged (branch checked out in a worktree), so PR state decides.
const after = view<{ state?: string; mergeCommit?: { oid?: string } | null }>(n, "state,mergeCommit");
if (after?.state !== "MERGED") refuse("NOT_MERGED", `merge exit ${merge.status}, state=${after?.state}`);
log(`MERGED pr=${n} verified_head=${verifiedHead} mergeCommit=${after?.mergeCommit?.oid ?? "null"}${merge.status === 0 ? "" : ` (gh merge exit ${merge.status}, PR is MERGED)`}`);
maybeSpawnPublisher();
closeSuperseded();
process.exit(0);
