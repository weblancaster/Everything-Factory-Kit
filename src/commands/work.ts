import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { assertConfirm, humanApprovalProof, type ApprovalProof } from "../challenge";
import { releaseConfirm } from "./pending";
import { runCheck } from "../checks";
import { sha256, sha256Files } from "../hash";
import { loadPlan } from "../plan";
import { canonicalJson, replay, type TaskState } from "../replay";
import { listLessons } from "../lessons";
import { readEvents, type Envelope } from "../events";
import { scrubString } from "../scrub";
import { artifactsDir, assertPlanIntact, effectiveTier, mutate, needsMigrate, runDir, type Tx } from "../state";
import { prependOwnExecDirToPath, rewriteSelfEfkCommand, runShell } from "../shell";
import { checkpointsEnabled } from "../user-config";
import { loadConfig } from "../config";
import { parseUsage, type Usage } from "../usage";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rd = (ctx: Ctx, run: string) => runDir(ctx, run);
/** Absolute path under .factory/ so a worker with a different cwd cannot misplace its output. */
const abs = (ctx: Ctx, ...parts: string[]) => resolve(join(fpath(ctx, ...parts)));

/** Files the contract covers: capsule, rubric, continue metadata, optional skills snapshot, optional intent, and every check file. */
function contractFiles(ctx: Ctx, tx: Tx, run: string): string[] {
  const checkFiles = tx.cfg.checks.flatMap((c) => (c.file ? [fpath(ctx, "..", c.file)] : []));
  const skillsPath = fpath(ctx, "runs", run, "skills.json");
  const skillsFiles = existsSync(skillsPath)
    ? (() => {
      try {
        const j = JSON.parse(readFileSync(skillsPath, "utf8")) as { skills?: Array<{ path?: string }> };
        const listed = Array.isArray(j.skills) ? j.skills : [];
        return listed
          .flatMap((s) => (typeof s.path === "string" ? [fpath(ctx, "..", s.path)] : []));
      } catch {
        return [] as string[];
      }
    })()
    : [];
  const maybeSkills = existsSync(skillsPath) ? [skillsPath] : [];
  const lessonsPath = fpath(ctx, "runs", run, "lessons.json");
  const lessonFiles = existsSync(lessonsPath)
    ? (() => {
      try {
        const j = JSON.parse(readFileSync(lessonsPath, "utf8")) as { lessons?: Array<{ path?: string }> };
        const listed = Array.isArray(j.lessons) ? j.lessons : [];
        return listed.flatMap((s) => (typeof s.path === "string" ? [fpath(ctx, "..", s.path)] : []));
      } catch {
        return [] as string[];
      }
    })()
    : [];
  const maybeLessons = existsSync(lessonsPath) ? [lessonsPath] : [];
  const intentPath = fpath(ctx, "runs", run, "intent.md");
  const maybeIntent = existsSync(intentPath) ? [intentPath] : [];
  return [fpath(ctx, "runs", run, "capsule.md"), fpath(ctx, "runs", run, "rubric.json"), fpath(ctx, "runs", run, "continue.json"), ...maybeSkills, ...skillsFiles, ...maybeLessons, ...lessonFiles, ...maybeIntent, ...checkFiles];
}

function findByRun(tx: Tx, run: string): TaskState {
  const t = Object.values(tx.board().tasks).find((x) => x.run_id === run);
  if (!t) throw new EfkError("RUN_NOT_FOUND", `No run ${run}.`, "Use the run_id printed by `efk next`.");
  return t;
}
const base = (t: TaskState) => ({ task_id: t.task_id, plan_id: t.plan_id, run_id: t.run_id, lineage_id: t.lineage_id, role: t.role, tier: t.tier, attempt: t.attempt });

function assertRolePromptApproved(ctx: Ctx, tx: Tx, roleId: string): void {
  const roleState = tx.board().roles[roleId];
  const hasGate = Boolean(roleState?.approved_sha256) || Object.keys(roleState?.references ?? {}).length > 0;
  if (!hasGate) return;
  const path = fpath(ctx, "roles", `${roleId}.md`);
  if (!existsSync(path)) throw new EfkError("ROLE_PROMPT_UNAPPROVED", `Role prompt ${roleId} is missing.`, "Restore `.factory/roles/<id>.md`, then approve via `efk pending --json` (chat) or `efk roles approve <id>` (terminal).");
  const currentSha = sha256(readFileSync(path, "utf8"));
  if (roleState?.approved_sha256 === currentSha) return;
  throw new EfkError("ROLE_PROMPT_UNAPPROVED", `Role prompt ${roleId} is not approved for its current content.`, "Run `efk roles diff <id>`, then approve via `efk pending --json` (chat) or `efk roles approve <id>` (terminal).");
}

function assertContract(ctx: Ctx, tx: Tx, t: TaskState): void {
  if (!t.run_id || sha256Files(contractFiles(ctx, tx, t.run_id)) !== t.contract_sha256) {
    tx.endAttempt(t, "TAMPER_DETECTED");
    throw new EfkError("TAMPER_DETECTED", `capsule, rubric or check files for ${t.run_id} changed after \`next\`.`, "The attempt was ended. Run `efk next` again.");
  }
}
const requireStatus = (t: TaskState, want: string) => {
  if (t.status !== want) throw new EfkError("INVALID_STATE", `Task ${t.task_id} is ${t.status}, expected ${want}.`, "Check `efk board`.");
};

export function sanitizeEvidence(raw: unknown, rubricIds: string[]): { evidence: Record<string, string>; warnings: string[] } {
  const warnings: string[] = [];
  if (!isObj(raw)) {
    warnings.push("evidence is not an object; dropped");
    return { evidence: {}, warnings };
  }
  const validIds = new Set(rubricIds);
  const evidence: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!validIds.has(k)) {
      warnings.push(`evidence key "${k}" is not in rubric; dropped`);
      continue;
    }
    if (typeof v !== "string") {
      warnings.push(`evidence for "${k}" is not a string; dropped`);
      continue;
    }
    if (v.length === 0) {
      warnings.push(`evidence for "${k}" is empty; dropped`);
      continue;
    }
    let val = scrubString(v);
    if (val.length > 300) {
      val = val.slice(0, 297) + "...";
      warnings.push(`evidence for "${k}" exceeded 300 characters; truncated`);
    }
    evidence[k] = val;
  }
  return { evidence, warnings };
}

type ArtifactSpec = { rel: string; abs: string; isDir: boolean };

type CitationRef = { path: string; startLine?: number; endLine?: number };

const normalizeRel = (p: string): string => p.replaceAll("\\", "/").replace(/^\.\//, "");

function artifactSpecs(ctx: Ctx, artifacts: string[]): ArtifactSpec[] {
  return artifacts.flatMap((a) => {
    const rel = normalizeRel(a);
    const absPath = fpath(ctx, "..", rel);
    if (!existsSync(absPath)) return [];
    const st = statSync(absPath);
    return [{ rel, abs: absPath, isDir: st.isDirectory() }];
  });
}

function listFilesUnder(absDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(absDir);
  return out;
}

function citableArtifactPaths(ctx: Ctx, specs: ArtifactSpec[]): string[] {
  const out = new Set<string>();
  for (const s of specs) {
    if (!s.isDir) {
      out.add(s.rel);
      continue;
    }
    for (const file of listFilesUnder(s.abs)) {
      out.add(normalizeRel(relative(ctx.root, file)));
    }
  }
  return [...out].sort();
}

function parseCitationRef(citation: string): CitationRef | null {
  const m = /^([^:\n]+?)(?::([0-9]+)(?:-([0-9]+))?)?$/.exec(citation.trim());
  if (!m) return null;
  const path = normalizeRel(m[1] ?? "");
  if (!path) return null;
  const startLine = m[2] ? Number(m[2]) : undefined;
  const endLine = m[3] ? Number(m[3]) : undefined;
  if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) return null;
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < startLine!)) return null;
  return { path, ...(startLine !== undefined ? { startLine } : {}), ...(endLine !== undefined ? { endLine } : {}) };
}

function fileLineCount(absPath: string): number {
  const body = readFileSync(absPath, "utf8");
  if (body.length === 0) return 0;
  return body.split("\n").length;
}

function artifactFilesForHash(ctx: Ctx, artifacts: string[]): string[] {
  const files: string[] = [];
  for (const rel of artifacts.map((a) => normalizeRel(a))) {
    const absPath = fpath(ctx, "..", rel);
    if (!existsSync(absPath)) continue;
    const st = statSync(absPath);
    if (st.isDirectory()) {
      files.push(...listFilesUnder(absPath));
    } else {
      files.push(absPath);
    }
  }
  return files.sort();
}

function resolvesArtifactCitation(ctx: Ctx, citation: string, specs: ArtifactSpec[]): boolean {
  const parsed = parseCitationRef(citation);
  if (!parsed) return false;
  const hit = specs.find((s) => {
    if (!s.isDir) return parsed.path === s.rel;
    if (!(parsed.path === s.rel || parsed.path.startsWith(`${s.rel}/`))) return false;
    const targetAbs = resolve(fpath(ctx, "..", parsed.path));
    const relToDir = relative(s.abs, targetAbs);
    return relToDir === "" || (!relToDir.startsWith("..") && !isAbsolute(relToDir));
  });
  if (!hit) return false;
  const targetAbs = resolve(fpath(ctx, "..", parsed.path));
  if (!existsSync(targetAbs) || statSync(targetAbs).isDirectory()) return false;
  if (parsed.startLine === undefined) return true;
  const max = fileLineCount(targetAbs);
  const end = parsed.endLine ?? parsed.startLine;
  return parsed.startLine <= max && end <= max;
}

function prevAttemptErrorCode(ctx: Ctx, run: string): string {
  const ev = readEvents(ctx)
    .filter((e) => e.run_id === run && typeof e.error_code === "string" && e.error_code.trim() !== "")
    .at(-1);
  return ev?.error_code ?? "UNKNOWN";
}

function prevAttemptHasMergeConflict(ctx: Ctx, run: string): boolean {
  return readEvents(ctx).some((e) => e.run_id === run && e.event === "requeued" && e.error_code === "MERGE_CONFLICT");
}

function prevAttemptHasBaselineRed(ctx: Ctx, run: string): boolean {
  return readEvents(ctx).some((e) => e.run_id === run && e.event === "requeued" && e.error_code === "BASELINE_RED");
}

function readPrevBranch(ctx: Ctx, run: string): string | null {
  const p = fpath(ctx, "artifacts", run, "pr.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!isObj(j) || typeof j.branch !== "string") return null;
    const branch = j.branch.trim();
    if (branch === "" || branch === "main") return null;
    return branch;
  } catch {
    return null;
  }
}

function readPrevPrNumber(ctx: Ctx, run: string): number | null {
  const p = fpath(ctx, "artifacts", run, "pr.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return isObj(j) && typeof j.number === "number" && Number.isInteger(j.number) && j.number > 0 ? j.number : null;
  } catch {
    return null;
  }
}

function findContinueRun(ctx: Ctx, taskId: string, attempt: number): string | null {
  for (let k = attempt - 1; k >= 1; k -= 1) {
    const run = `${taskId}-a${k}`;
    if (readPrevBranch(ctx, run)) return run;
  }
  return null;
}

function readPrHeadSha(ctx: Ctx, run: string): string | null {
  const p = fpath(ctx, "artifacts", run, "pr.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return isObj(j) && typeof j.head_sha === "string" && /^[0-9a-f]{40}$/.test(j.head_sha) ? j.head_sha : null;
  } catch {
    return null;
  }
}

function readVerifiedHeadSha(ctx: Ctx, run: string): string | null {
  const p = fpath(ctx, "runs", run, "verified-head.json");
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as unknown;
    return isObj(j) && typeof j.head_sha === "string" && /^[0-9a-f]{40}$/.test(j.head_sha) ? j.head_sha : null;
  } catch {
    return null;
  }
}

function prevAttemptRejection(ctx: Ctx, run: string): string | null {
  const ev = readEvents(ctx)
    .filter((e) => e.run_id === run && e.event === "release_rejected" && typeof e.reason === "string" && e.reason.trim() !== "")
    .at(-1);
  return ev?.reason ? scrubString(ev.reason) : null;
}

type VerdictFailures = {
  l1?: { id?: unknown; code?: unknown }[];
  l2?: { id?: unknown; score?: unknown; citation?: unknown }[];
  graded?: unknown;
};

type RetryFailure = { id: string; detail: string };

function previousAttemptFailures(ctx: Ctx, run: string): RetryFailure[] {
  const isConflict = prevAttemptHasMergeConflict(ctx, run);
  const isBaseline = prevAttemptHasBaselineRed(ctx, run);
  const rejectionReason = prevAttemptRejection(ctx, run);
  const verdictPath = fpath(ctx, "runs", run, "verdict.json");
  if (!existsSync(verdictPath)) {
    if (isConflict) {
      return [{
        id: "CONFLICT:main",
        detail: "merge conflict with main: start from your previous branch (continue.json), merge origin/main into it, resolve keeping both sides' behaviour, run all gates, push to the same branch and PR (never force-push)",
      }];
    }
    if (isBaseline) {
      return [{
        id: "BASELINE:main",
        detail: "BASELINE_RED: the previous attempt's failing checks also fail on main; no code change is required for them",
      }];
    }
    if (rejectionReason) return [{ id: "HUMAN:rejection", detail: `human rejected: ${rejectionReason}` }];
    return [{ id: `ERR:${prevAttemptErrorCode(ctx, run)}`, detail: "ended without a verdict" }];
  }

  let verdict: VerdictFailures = {};
  try {
    verdict = JSON.parse(readFileSync(verdictPath, "utf8")) as VerdictFailures;
  } catch {
    verdict = {};
  }

  const failures: RetryFailure[] = [];
  if (isConflict) {
    failures.push({
      id: "CONFLICT:main",
      detail: "merge conflict with main: start from your previous branch (continue.json), merge origin/main into it, resolve keeping both sides' behaviour, run all gates, push to the same branch and PR (never force-push)",
    });
  }
  if (isBaseline) {
    failures.push({
      id: "BASELINE:main",
      detail: "BASELINE_RED: the previous attempt's failing checks also fail on main; no code change is required for them",
    });
  }
  if (rejectionReason) failures.push({ id: "HUMAN:rejection", detail: `human rejected: ${rejectionReason}` });

  const gradedSet = Array.isArray(verdict.graded)
    ? new Set(verdict.graded.filter((x): x is string => typeof x === "string"))
    : null;
  const l2 = Array.isArray(verdict.l2) ? verdict.l2 : [];
  for (const c of l2) {
    const id = typeof c.id === "string" ? c.id : null;
    const score = typeof c.score === "number" ? c.score : null;
    if (!id || score === 1) continue;
    if (gradedSet && !gradedSet.has(id)) continue;
    const citation = typeof c.citation === "string" ? scrubString(c.citation) : "";
    failures.push({ id: `L2:${id}`, detail: citation === "" ? "score 0" : citation });
  }

  if (!isBaseline) {
    const l1 = Array.isArray(verdict.l1) ? verdict.l1 : [];
    for (const c of l1) {
      const id = typeof c.id === "string" ? c.id : null;
      const code = typeof c.code === "number" ? c.code : null;
      if (!id || code === null || code === 0) continue;
      failures.push({ id: `L1:${id}`, detail: `exit ${code}` });
    }
  }

  return failures;
}

function previousAttemptFailureIds(ctx: Ctx, run: string): string[] {
  return previousAttemptFailures(ctx, run).map((f) => f.id);
}

export function retryResponsesInstruction(ids: string[]): string {
  const example = {
    responses: ids.map((id) => ({ id, action: "FIX" as const, note: "describe what you changed" })),
  };
  return [
    "",
    "Add `responses` to result.json for retry submit:",
    '- Include exactly one entry per id listed above using {"id","action":"FIX"|"CONTEST","note","citation"}.',
    "- Use action CONTEST only when you are disputing a retry id and include a non-empty citation.",
    "- CONTEST is not allowed for ids that start with HUMAN:, ERR:, CONFLICT:, or BASELINE:.",
    "- Example (fill in each note before submit):",
    "```json",
    JSON.stringify(example, null, 2),
    "```",
  ].join("\n");
}

export function previousAttemptSection(ctx: Ctx, run: string): string {
  const head = `## Previous attempt (${run})\n`;
  const failures = previousAttemptFailures(ctx, run);
  if (failures.length === 0) return `${head}\n- no recorded failures\n`;
  const ids = failures.map((f) => f.id);
  return `${head}\n${failures.map((f) => `- ${f.id}: ${f.detail}`).join("\n")}\n${retryResponsesInstruction(ids)}\n`;
}

function submittedCriteriaForRun(ctx: Ctx, run: string): string[] | null {
  const submitted = [...readEvents(ctx)].reverse().find((e) => e.run_id === run && e.event === "submitted");
  if (!submitted || !Array.isArray(submitted.criteria)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of submitted.criteria) {
    if (typeof id !== "string" || id.trim() === "" || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function checkpointState(events: readonly Envelope[], task_id: string, rubricIds: string[]): { passed: string[] } {
  const latestQueuedSeq = [...events].reverse().find((e) => e.task_id === task_id && e.event === "task_queued")?.seq ?? 0;
  const seen = new Set<string>();
  for (const e of events) {
    if (e.seq <= latestQueuedSeq || e.task_id !== task_id || e.event !== "checkpoint_passed" || !Array.isArray(e.criteria)) continue;
    for (const id of e.criteria) {
      if (typeof id === "string" && id.trim() !== "") seen.add(id);
    }
  }
  return { passed: rubricIds.filter((id) => seen.has(id)) };
}

function previousRunCheckpointPass(ctx: Ctx, run: string | null): { graded: string[] } | null {
  if (!run) return null;
  const p = fpath(ctx, "runs", run, "verdict.json");
  if (!existsSync(p)) return null;
  try {
    const v = JSON.parse(readFileSync(p, "utf8")) as { checkpoint?: unknown; pass?: unknown; graded?: unknown };
    if (v.checkpoint !== true || v.pass !== true || !Array.isArray(v.graded)) return null;
    const graded = v.graded.filter((x): x is string => typeof x === "string");
    return { graded };
  } catch {
    return null;
  }
}

export function next(ctx: Ctx, roleId: string): Record<string, unknown> {
  return mutate(ctx, (tx) => {
    const role = tx.cfg.roles.find((r) => r.id === roleId);
    if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "See .factory/efk.yaml.");
    if (role.stage === "VERIFY") return nextForVerifier(ctx, tx);
    if (role.stage !== "PRODUCE") throw new EfkError("ROLE_NOT_PULLABLE", `${roleId} is a ${role.stage} role.`, "Only PRODUCE and VERIFY roles use `efk next`.");
    assertRolePromptApproved(ctx, tx, roleId);
    const claimed = Object.values(tx.board().tasks).filter((x) => x.status === "claimed").length;
    if (claimed >= tx.cfg.budgets.max_active_runs)
      throw new EfkError("MAX_ACTIVE_RUNS", `${claimed} runs already claimed (max_active_runs ${tx.cfg.budgets.max_active_runs}).`, "Submit or let those claims expire first.");
    const t = Object.values(tx.board().tasks).filter((x) => x.status === "queued" && x.role === roleId).sort((a, b) => a.queued_seq - b.queued_seq)[0];
    if (!t) return { task: null, state_version: tx.board().state_version };
    assertPlanIntact(ctx, t.plan_id);
    const spec = loadPlan(ctx, tx.cfg, t.plan_id).tasks.find((x) => `${t.plan_id}.${x.id}` === t.task_id);
    if (!spec) throw new EfkError("PLAN_INVALID", `Task ${t.task_id} is not in its plan.`, "Re-add the plan.");
    const attempt = t.attempt + 1;
    let intentContent: string | null = null;
    if (spec.workflow) {
      const wfPath = fpath(ctx, "workflows", `${spec.workflow}.md`);
      if (!existsSync(wfPath)) {
        throw new EfkError("PLAN_INVALID", `task ${t.task_id}: missing workflow ${spec.workflow}`, "Import workflows first.");
      }
      intentContent = readFileSync(wfPath, "utf8");
      const currentWfSha = sha256(intentContent);
      const approvedWf = tx.board().workflows[spec.workflow];
      if (!approvedWf || approvedWf.approved_sha256 !== currentWfSha) {
        throw new EfkError("WORKFLOW_UNAPPROVED", `workflow ${spec.workflow} is not approved for its current content.`, "Run `efk workflows diff <id>`, then approve via `efk pending --json` (chat) or `efk workflows approve <id>` (terminal).");
      }
    }
    const run_id = `${t.task_id}-a${attempt}`;
    mkdirSync(rd(ctx, run_id), { recursive: true });
    mkdirSync(artifactsDir(ctx, run_id), { recursive: true });
    if (intentContent !== null) {
      writeFileSync(fpath(ctx, "runs", run_id, "intent.md"), intentContent);
    }
    const roleBody = existsSync(fpath(ctx, "roles", `${roleId}.md`)) ? readFileSync(fpath(ctx, "roles", `${roleId}.md`), "utf8") : "";
    const prevRunId = attempt > 1 ? `${t.task_id}-a${attempt - 1}` : null;
    const continueRunId = findContinueRun(ctx, t.task_id, attempt);
    const continueBranch = continueRunId ? readPrevBranch(ctx, continueRunId) : null;
    const continuePr = continueRunId ? readPrevPrNumber(ctx, continueRunId) : null;
    if (continueBranch) {
      const continueJson = continuePr ? { branch: continueBranch, pr: continuePr } : { branch: continueBranch };
      writeFileSync(fpath(ctx, "runs", run_id, "continue.json"), `${JSON.stringify(continueJson)}\n`);
    }

    const rubricIds = (spec.rubric ?? []).map((r) => r.id);
    const checkpointsOn = checkpointsEnabled(tx.cfg);
    const passed = checkpointsOn ? checkpointState(readEvents(ctx), t.task_id, rubricIds).passed : [];
    const passedSet = new Set(passed);
    const remaining = rubricIds.filter((id) => !passedSet.has(id));
    const checkpointPass = previousRunCheckpointPass(ctx, prevRunId);

    const rubricLines = (spec.rubric ?? []).map((r) => `- ${r.id}: ${r.criterion}`).join("\n");
    const rubricSection = (spec.rubric ?? []).length > 0
      ? `\n## Acceptance criteria (graded)\n\n${rubricLines}\n\nThe verifier scores each criterion 1 or 0 from your diff and tests, with a citation. Write at least one test per criterion whose name starts with its id, covering every sub-case it lists. Put an \`evidence\` map in result.json: {"<id>": "<test name or file:line>"}. Each evidence value is at most 300 characters (one test name or file:line); longer values are cut.\n`
      : "";
    const checkpointSection = checkpointsOn
      ? `\n## Checkpoints\n\nYou may submit a checkpoint by adding this optional shape to result.json:\n\n\`\`\`json\n{"checkpoint":{"criteria":["${rubricIds[0] ?? "AC-1"}"]}}\n\`\`\`\n\n- Passed ids: ${passed.length > 0 ? passed.join(", ") : "(none)"}\n- Remaining ids: ${remaining.length > 0 ? remaining.join(", ") : "(none)"}\n- Passed ids are re-graded at every later checkpoint and again on the final submit.\n`
      : "";

    let capsule = `# Task ${t.task_id} (attempt ${attempt})\n\n${spec.description}\n`;
    if (intentContent !== null) {
      capsule += `\n## Intent (workflow ${spec.workflow})\n\n${intentContent}\nFollow this intent. If the task conflicts with it, say so in result.json summary; do not silently pick one.\n`;
    }
    if (spec.steps && spec.steps.length > 0) capsule += `\n## Steps\n\n${spec.steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n`;
    capsule += rubricSection;
    capsule += checkpointSection;
    if (continueBranch) {
      const continueInstruction = continuePr
        ? `Continue on branch ${continueBranch} (already checked out) and its PR #${continuePr}: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #${continuePr} is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.`
        : `Continue on branch ${continueBranch} (already checked out): push to it, never force-push; open a draft PR from it if none is open. Write pr.json with that PR number and the pushed head SHA.`;
      if (checkpointPass) {
        const cpPassed = checkpointPass.graded.filter((id) => rubricIds.includes(id));
        const cpPassedSet = new Set(cpPassed);
        const cpRemaining = rubricIds.filter((id) => !cpPassedSet.has(id));
        capsule += `\n## Checkpoint passed (${prevRunId})\n\n- Passed ids: ${cpPassed.length > 0 ? cpPassed.join(", ") : "(none)"}\n- Remaining ids: ${cpRemaining.length > 0 ? cpRemaining.join(", ") : "(none)"}\n\n${continueInstruction}\n`;
      } else {
        capsule += `\n${continueInstruction}\n`;
      }
    }
    if (prevRunId && !checkpointPass) capsule += `\n${previousAttemptSection(ctx, prevRunId)}`;

    const approvedLessons = listLessons(ctx, tx.board(), roleId)
      .filter((l) => l.state === "approved")
      .sort((a, b) => a.id.localeCompare(b.id));
    if (approvedLessons.length > 0) {
      const shown = approvedLessons.slice(0, 20);
      const lines = shown.map((l) => `- ${l.rule} (${l.id} v${l.version})`);
      const hidden = approvedLessons.length - shown.length;
      if (hidden > 0) lines.push(`- (${hidden} more approved lessons not shown; run efk lessons list)`);
      capsule += `\n## Lessons (${roleId})\n\nApproved by the human from earlier runs. Follow each one; if one conflicts with this task, say so in result.json summary.\n\n${lines.join("\n")}\n`;
      writeFileSync(
        fpath(ctx, "runs", run_id, "lessons.json"),
        `${JSON.stringify({ lessons: shown.map((l) => ({ role: l.role, id: l.id, path: l.path, sha256: l.sha256 })) }, null, 2)}\n`,
      );
    }

    capsule += `\n## Role: ${roleId}\n\n${roleBody}\n## Deliver\n\n- Write artifacts under ${abs(ctx, "artifacts", run_id)}/\n- Write ${abs(ctx, "runs", run_id, "result.json")}: {"summary": string, "artifacts": [paths relative to repo root]}\n- If your tool shows token usage, add \`usage\` {input_tokens, output_tokens, cost_usd, source:"self"} to the JSON; otherwise omit it.\n- Notes go in progress.md (never shown to the verifier).\n- Checks that will run: ${spec.checks.join(", ")}\n`;
    writeFileSync(fpath(ctx, "runs", run_id, "capsule.md"), capsule);
    writeFileSync(fpath(ctx, "runs", run_id, "rubric.json"), `${JSON.stringify({ criteria: spec.rubric, checks: spec.checks }, null, 2)}\n`);
    writeFileSync(fpath(ctx, "runs", run_id, "progress.md"), "");
    tx.emit({ event: "claimed", ...base(t), run_id, attempt, status: "claimed", contract_sha256: sha256Files(contractFiles(ctx, tx, run_id)) });
    return {
      task: t.task_id, run_id, attempt, state_version: tx.board().state_version,
      capsule: `.factory/runs/${run_id}/capsule.md`, rubric: `.factory/runs/${run_id}/rubric.json`, artifacts_dir: `.factory/artifacts/${run_id}`,
    };
  }, {
    onDuplicate: (events, b) => {
      const hit = [...events].reverse().find((e) => e.op_id === ctx.opId && (e.event === "claimed" || e.event === "review_claimed"));
      if (!hit?.run_id || !hit.task_id) return { task: null, state_version: b.state_version };
      if (hit.event === "claimed") {
        if (hit.attempt === null) return { task: null, state_version: b.state_version };
        return {
          task: hit.task_id,
          run_id: hit.run_id,
          attempt: hit.attempt,
          state_version: b.state_version,
          capsule: `.factory/runs/${hit.run_id}/capsule.md`,
          rubric: `.factory/runs/${hit.run_id}/rubric.json`,
          artifacts_dir: `.factory/artifacts/${hit.run_id}`,
        };
      }
      return {
        task: hit.task_id,
        run_id: hit.run_id,
        capsule: `.factory/runs/${hit.run_id}/verifier-capsule.md`,
        state_version: b.state_version,
      };
    },
  });
}

/** Verifier capsule = rubric + result. In artifact citation mode it also includes citation rules and citable paths. */
function nextForVerifier(ctx: Ctx, tx: Tx): Record<string, unknown> {
  const nowMs = ctx.now().getTime();
  const t = Object.values(tx.board().tasks)
    .filter((x) => x.status === "submitted")
    .filter((x) => {
      if (!x.review_lease_expires_at) return true;
      const leaseUntil = Date.parse(x.review_lease_expires_at);
      return Number.isNaN(leaseUntil) || leaseUntil <= nowMs;
    })
    .sort((a, b) => a.queued_seq - b.queued_seq)[0];
  if (!t?.run_id) return { task: null, state_version: tx.board().state_version };
  assertPlanIntact(ctx, t.plan_id);
  const run = t.run_id;
  const leaseExpiresAt = new Date(nowMs + tx.cfg.budgets.wall_sec * 1000).toISOString();
  const result = JSON.parse(readFileSync(fpath(ctx, "runs", run, "result.json"), "utf8")) as { artifacts: string[]; evidence?: Record<string, string> };
  const specs = artifactSpecs(ctx, result.artifacts);
  const mode = tx.cfg.verify.citations;
  const rubric = readFileSync(fpath(ctx, "runs", run, "rubric.json"), "utf8");
  const parsedRubric = JSON.parse(rubric) as { criteria?: Array<{ id: string; criterion?: string }>; checks?: string[] };
  const rubricIds = (parsedRubric.criteria ?? []).map((c) => c.id);
  const submittedCriteria = submittedCriteriaForRun(ctx, run);
  const gradedSet = submittedCriteria ? new Set(submittedCriteria) : null;
  const reviewedCriteria = gradedSet ? (parsedRubric.criteria ?? []).filter((c) => gradedSet.has(c.id)) : (parsedRubric.criteria ?? []);
  const reviewRubric = JSON.stringify({ ...parsedRubric, criteria: reviewedCriteria }, null, 2);
  const checkpointReviewSection = gradedSet
    ? `## Checkpoint review\n\nScore only these rubric ids for this run:\n${reviewedCriteria.map((c) => `- ${c.id}`).join("\n") || "- (none)"}\n\n`
    : "";
  const intentPath = fpath(ctx, "runs", run, "intent.md");
  const intentSection = existsSync(intentPath)
    ? `## Intent\n\n${readFileSync(intentPath, "utf8")}\nScore 0 any criterion whose evidence contradicts this intent.\n\n`
    : "";
  let evidenceSection = "";
  if ("evidence" in result && result.evidence !== undefined) {
    const { evidence } = sanitizeEvidence(result.evidence, rubricIds);
    if (Object.keys(evidence).length > 0) {
      const lines = Object.entries(evidence).map(([id, val]) => `- ${id}: ${val}`);
      evidenceSection = `## Producer-claimed evidence (verify each claim; do not trust it)\n\n${lines.join("\n")}\n\n`;
    }
  }
  const artifactModeSection = mode === "artifact"
    ? (() => {
      const listed = citableArtifactPaths(ctx, specs);
      const paths = listed.length > 0 ? listed.map((p) => `- ${p}`).join("\n") : "- (none)";
      return `## Citation rule (artifact mode)\n\nA criterion can score 1 only when its citation matches <path>[:<line>[-<line>]], resolves to a listed artifact path (or a file under a listed artifact directory), and any cited lines exist in that file.\n\n## Citable artifact paths\n\n${paths}\n\n`;
    })()
    : "";
  const retryContestGuidance = t.attempt > 1
    ? "A CONTEST response is valid only if its citation supports it; otherwise score the criterion 0.\n\n"
    : "";
  const path = fpath(ctx, "runs", run, "verifier-capsule.md");
  writeFileSync(
    path,
    `# Verify ${t.task_id}\n\nScore each rubric criterion 1 or 0 with a non-empty citation. Write your review to ${abs(ctx, "runs", run, "review.json")} as {"criteria":[{"id","score","citation"}]}. If your tool shows token usage, add optional \`usage\` {input_tokens, output_tokens, cost_usd, source:"self"}; otherwise omit it.\n\n${retryContestGuidance}Artifacts dir: ${abs(ctx, "artifacts", run)}\n\n${intentSection}${artifactModeSection}${checkpointReviewSection}${evidenceSection}## rubric.json\n\n${reviewRubric}\n## result.json\n\n${readFileSync(fpath(ctx, "runs", run, "result.json"), "utf8")}\n`,
  );
  tx.emit({ event: "review_claimed", ...base(t), status: "submitted", lease_expires_at: leaseExpiresAt });
  return { task: t.task_id, run_id: run, capsule: `.factory/runs/${run}/verifier-capsule.md`, state_version: tx.board().state_version };
}

const MAX_REVIEW_FAILURES = 2;

/** A reviewer crash/timeout/invalid output: task stays submitted, producer attempt untouched; 2nd failure on one run blocks the task. */
export function reviewFailed(ctx: Ctx, run: string, code: "REVIEW_TIMEOUT" | "REVIEW_INVALID", durationMs?: number, usage?: Usage | null): { blocked: boolean } {
  return mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    requireStatus(t, "submitted");
    tx.emit({
      event: "review_failed", ...base(t), status: "submitted", error_code: code, duration_ms: durationMs ?? null,
      ...(usage ? {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cost_usd: usage.cost_usd,
        usage_source: usage.source,
      } : {}),
    });
    const taskEvents = readEvents(ctx).filter((e) => e.task_id === t.task_id);
    const lastReverifySeq = taskEvents.filter((e) => e.event === "reverify").at(-1)?.seq ?? 0;
    const lastQueuedSeq = taskEvents.filter((e) => e.event === "task_queued").at(-1)?.seq ?? 0;
    const floorSeq = Math.max(lastReverifySeq, lastQueuedSeq);
    const n = taskEvents.filter((e) => e.event === "review_failed" && e.seq > floorSeq).length;
    if (n < MAX_REVIEW_FAILURES) return { blocked: false };
    const blockedStatus = t.tier === "HUMAN" ? "blocked_human" : "blocked_founder";
    tx.emit({ event: blockedStatus, ...base(t), status: blockedStatus, error_code: "REVIEW_FAILED_TWICE" });
    return { blocked: true };
  }, {
    onDuplicate: (events, b) => {
      const hit = [...events].reverse().find((e) => e.op_id === ctx.opId && e.event === "review_failed");
      if (!hit?.task_id) return { blocked: false };
      const t = b.tasks[hit.task_id];
      const blocked = t?.status === "blocked_human" || t?.status === "blocked_founder";
      return { blocked };
    },
  });
}

/** Checks result.json (and pr.json when the role requires a PR) exactly as `submit` needs them. Read-only. */
export function readValidResult(ctx: Ctx, run: string): { ok: true } | { ok: false; why: string } {
  const p = fpath(ctx, "runs", run, "result.json");
  if (!existsSync(p)) return { ok: false, why: "is missing" };
  let r: unknown;
  try {
    r = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { ok: false, why: "is not valid JSON" };
  }
  if (!isObj(r) || typeof r.summary !== "string" || !Array.isArray(r.artifacts) || !r.artifacts.every((a) => typeof a === "string"))
    return { ok: false, why: 'must be {"summary": string, "artifacts": string[]}' };
  const artifacts = r.artifacts as string[];
  const missing = artifacts.find((a) => !existsSync(fpath(ctx, "..", a)));
  if (missing) return { ok: false, why: `lists a missing artifact: ${missing}` };
  const task = Object.values(replay(readEvents(ctx)).tasks).find((x) => x.run_id === run);
  if (task && loadConfig(ctx).roles.find((x) => x.id === task.role)?.requires_pr) {
    const prRel = `.factory/artifacts/${run}/pr.json`;
    const prPath = fpath(ctx, "artifacts", run, "pr.json");
    if (!existsSync(prPath)) return { ok: false, why: "pr.json is missing (role requires_pr)" };
    if (!artifacts.includes(prRel)) return { ok: false, why: `must list ${prRel} in artifacts (role requires_pr)` };
    let pr: unknown;
    try {
      pr = JSON.parse(readFileSync(prPath, "utf8"));
    } catch {
      return { ok: false, why: "pr.json is not valid JSON" };
    }
    const ok =
      isObj(pr) &&
      typeof pr.number === "number" && Number.isInteger(pr.number) && pr.number > 0 &&
      typeof pr.branch === "string" && pr.branch !== "" && pr.branch === pr.branch.trim() && pr.branch !== "main" &&
      typeof pr.head_sha === "string" && /^[0-9a-f]{40}$/.test(pr.head_sha);
    if (!ok) return { ok: false, why: 'pr.json must be {"number": positive int, "branch": non-empty, no surrounding whitespace, not "main", "head_sha": 40 lowercase hex}' };
  }
  return { ok: true };
}

function isClaimed(ctx: Ctx, run: string): boolean {
  return Object.values(replay(readEvents(ctx)).tasks).some((t) => t.run_id === run && t.status === "claimed");
}

/** Wall-clock overrun: ends the attempt as CLAIM_EXPIRED (back to queued, or blocked_human/blocked_founder on the 2nd attempt). */
export function expireAttempt(ctx: Ctx, run: string, durationMs?: number, usage?: Usage | null): void {
  // Finished work survives expiry: same attempt, same run, same PR. An invalid result keeps the requeue below.
  if (readValidResult(ctx, run).ok && isClaimed(ctx, run)) return submit(ctx, run, durationMs, usage, { salvaged: true });
  mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    if (t.status === "claimed") tx.endAttempt(t, "CLAIM_EXPIRED", durationMs, usage);
  }, {
    onDuplicate: () => {},
  });
}

export function submit(ctx: Ctx, run: string, durationMs?: number, usage?: Usage | null, opts?: { salvaged?: boolean }): void {
  mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    if (t.status === "cancelled") {
      throw new EfkError("INVALID_STATE", `Task ${t.task_id} is cancelled.`, `If this worker already pushed after cleanup, re-run the cancel hook manually: EFK_TASK_ID=${t.task_id} EFK_RUN_IDS=\"${t.run_id ?? ""}\" bun factory/cancel.ts`);
    }
    requireStatus(t, "claimed");
    assertPlanIntact(ctx, t.plan_id);
    assertContract(ctx, tx, t);
    const invalid = (why: string) => {
      tx.endAttempt(t, "RESULT_INVALID", durationMs, usage ?? null);
      return new EfkError("RESULT_INVALID", `result.json ${why}`, "The attempt was ended. Run `efk next` again.");
    };
    const rv = readValidResult(ctx, run);
    if (!rv.ok) throw invalid(rv.why);
    const r = JSON.parse(readFileSync(fpath(ctx, "runs", run, "result.json"), "utf8")) as Record<string, unknown>;

    const spec = loadPlan(ctx, tx.cfg, t.plan_id).tasks.find((x) => `${t.plan_id}.${x.id}` === t.task_id);
    const rubricIds = (spec?.rubric ?? []).map((x) => x.id);
    const checkpointMode = checkpointsEnabled(tx.cfg);
    const alreadyPassed = checkpointState(readEvents(ctx), t.task_id, rubricIds).passed;
    const alreadyPassedSet = new Set(alreadyPassed);

    let gradedCriteria: string[] | null = null;
    if (checkpointMode && "checkpoint" in r && r.checkpoint !== undefined) {
      const cp = r.checkpoint;
      const invalidCheckpoint = (why: string) => new EfkError("CHECKPOINT_INVALID", `result.json checkpoint ${why}`);
      if (!isObj(cp) || !Array.isArray(cp.criteria) || !cp.criteria.every((id) => typeof id === "string")) throw invalidCheckpoint('must be {"criteria": string[]}');
      const rawCriteria = cp.criteria as string[];
      if (rawCriteria.length === 0) throw invalidCheckpoint("criteria cannot be empty");
      const claimed = [...new Set(rawCriteria.map((x) => x.trim()).filter((x) => x !== ""))];
      if (claimed.length === 0) throw invalidCheckpoint("criteria cannot be empty");
      const unknown = claimed.find((id) => !rubricIds.includes(id));
      if (unknown) throw invalidCheckpoint(`contains unknown id ${unknown}`);
      const newlyClaimed = claimed.filter((id) => !alreadyPassedSet.has(id));
      if (newlyClaimed.length === 0) throw invalidCheckpoint("must include at least one id not already passed");
      const cumulativeSet = new Set([...alreadyPassed, ...claimed]);
      gradedCriteria = rubricIds.filter((id) => cumulativeSet.has(id));
      if (gradedCriteria.length === rubricIds.length) throw invalidCheckpoint("cannot cover the full rubric; use a final submit");
    }

    const responsesInvalid = (why: string) => new EfkError("RESPONSES_INCOMPLETE", `result.json responses ${why}`, "Answer each retry id exactly once using FIX or CONTEST (with citation for CONTEST), then submit again.");
    if (t.attempt > 1) {
      const prevRun = `${t.task_id}-a${t.attempt - 1}`;
      const requiredIds = previousAttemptFailureIds(ctx, prevRun);
      const required = new Set(requiredIds);
      const seen = new Map<string, number>();
      const raw = "responses" in r ? r.responses : undefined;
      const responses = raw === undefined ? [] : raw;
      if (!Array.isArray(responses)) throw responsesInvalid("must be an array when present");
      for (const item of responses) {
        if (!isObj(item)) throw responsesInvalid("contains a non-object entry");
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const action = item.action;
        const note = item.note;
        const citation = item.citation;
        if (id === "") throw responsesInvalid("contains an entry with empty id");
        if (!required.has(id)) throw responsesInvalid(`includes unknown id ${id}`);
        if (action !== "FIX" && action !== "CONTEST") throw responsesInvalid(`for ${id} must use action FIX or CONTEST`);
        if (typeof note !== "string" || note.trim() === "") throw responsesInvalid(`for ${id} must include a non-empty note`);
        if (action === "CONTEST") {
          if (id.startsWith("HUMAN:") || id.startsWith("ERR:") || id.startsWith("CONFLICT:") || id.startsWith("BASELINE:")) {
            throw responsesInvalid(`for ${id} cannot use CONTEST`);
          }
          if (typeof citation !== "string" || citation.trim() === "") throw responsesInvalid(`for ${id} must include a non-empty citation when action is CONTEST`);
        }
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
      for (const id of requiredIds) {
        const n = seen.get(id) ?? 0;
        if (n !== 1) throw responsesInvalid(`must include exactly one response for ${id}`);
      }
    }

    if ("evidence" in r && r.evidence !== undefined) {
      const { warnings } = sanitizeEvidence(r.evidence, rubricIds);
      if (warnings.length > 0) {
        writeFileSync(fpath(ctx, "runs", run, "evidence-warnings.json"), `${JSON.stringify({ warnings }, null, 2)}\n`);
      }
    }

    let resultUsage: Usage | null = null;
    if (usage === undefined) {
      try {
        const parsed = parseUsage(r.usage);
        resultUsage = parsed ? { ...parsed, source: "self" } : null;
      } catch {
        throw invalid("usage must be {input_tokens, output_tokens, cost_usd, source}");
      }
    }
    const finalUsage = usage ?? resultUsage;
    const artifacts = r.artifacts as string[];
    const prPath = tx.cfg.roles.find((x) => x.id === t.role)?.requires_pr ? fpath(ctx, "artifacts", run, "pr.json") : null;
    const prBytes = prPath ? readFileSync(prPath, "utf8") : null;

    const tier = effectiveTier(tx.cfg, t.tier as never, t.role, [], artifacts);
    const artHash = sha256Files(artifactFilesForHash(ctx, artifacts));
    if (prPath && prBytes !== null && readFileSync(prPath, "utf8") !== prBytes) throw invalid("pr.json changed during submit");
    tx.emit({
      event: "submitted", ...base(t), tier, status: "submitted",
      ...(opts?.salvaged ? { salvaged: true } : {}),
      ...(gradedCriteria ? { criteria: gradedCriteria } : {}),
      artifacts_sha256: artHash,
      duration_ms: durationMs ?? null,
      ...(finalUsage ? {
        input_tokens: finalUsage.input_tokens,
        output_tokens: finalUsage.output_tokens,
        cost_usd: finalUsage.cost_usd,
        usage_source: finalUsage.source,
      } : {}),
    });
  }, {
    onDuplicate: () => {},
  });
}

type VerdictCriterion = { id: string; score: number; citation: string; citation_unresolved?: true };
type Verdict = { criteria: VerdictCriterion[] };

export function verify(ctx: Ctx, run: string, verdictFile: string, durationMs?: number, usage?: Usage | null): { pass: boolean; checkpoint?: boolean } {
  // Phase 1: Pre-phase under the board lock (short mutate).
  const pre = mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    requireStatus(t, "submitted");
    assertPlanIntact(ctx, t.plan_id);
    assertContract(ctx, tx, t);
    const result = JSON.parse(readFileSync(fpath(ctx, "runs", run, "result.json"), "utf8")) as { artifacts: string[] };
    const artifactsSha = sha256Files(artifactFilesForHash(ctx, result.artifacts));
    if (artifactsSha !== tx.board().tasks[t.task_id]?.artifacts_sha256) {
      tx.endAttempt(t, "TAMPER_DETECTED");
      throw new EfkError("TAMPER_DETECTED", "artifacts changed after submit.", "The attempt was ended. Run `efk next` again.");
    }
    const spec = loadPlan(ctx, tx.cfg, t.plan_id).tasks.find((x) => `${t.plan_id}.${x.id}` === t.task_id);
    const fullRubric = spec?.rubric ?? [];
    const submittedCriteria = submittedCriteriaForRun(ctx, run);
    const gradedRubric = submittedCriteria
      ? fullRubric.filter((c) => submittedCriteria.includes(c.id))
      : fullRubric;
    return {
      taskId: t.task_id,
      status: t.status,
      runId: t.run_id,
      attempt: t.attempt,
      contractSha256: t.contract_sha256,
      artifactsSha256: artifactsSha,
      checks: spec?.checks ?? [],
      rubric: fullRubric,
      gradedRubric,
      submittedCriteria,
      cfgChecks: tx.cfg.checks,
      artifacts: result.artifacts,
      citationMode: tx.cfg.verify.citations,
      baselineRedMode: tx.cfg.verify.baseline_red === "on",
    };
  });

  // Phase 2: Run L1 checks with NO lock held.
  const env = { ...ctx.checkEnv, EFK_RUN_DIR: rd(ctx, run), EFK_ARTIFACTS_DIR: artifactsDir(ctx, run), EFK_RUN_ID: run };
  const l1 = pre.checks.map((id) =>
    runCheck(pre.cfgChecks.find((c) => c.id === id) ?? { id, kind: "script", command: "false", timeout_sec: 1 }, ctx.root, env),
  );
  const timedOut = l1.some((c) => c.timedOut);
  const l1Pass = l1.length > 0 && l1.every((c) => c.code === 0);
  const l1Failed = l1.filter((c) => c.code !== 0);
  const allL1FailWith13 = l1Failed.length > 0 && l1Failed.every((c) => c.code === 13);

  // Phase 3: Commit phase under the lock.
  return mutate(ctx, (tx) => {
    const t = tx.board().tasks[pre.taskId];
    if (
      !t ||
      t.status !== pre.status ||
      t.run_id !== pre.runId ||
      t.attempt !== pre.attempt ||
      t.contract_sha256 !== pre.contractSha256 ||
      t.artifacts_sha256 !== pre.artifactsSha256
    ) {
      throw new EfkError("INVALID_STATE", "task changed while checks ran", "Check `efk board`.");
    }

    let verdict: Verdict = { criteria: [] };
    let reviewUsage: Usage | null = null;
    try {
      const v = JSON.parse(readFileSync(verdictFile, "utf8")) as unknown;
      if (isObj(v) && Array.isArray(v.criteria)) verdict = v as Verdict;
      if (usage === undefined && isObj(v)) {
        try {
          const parsed = parseUsage(v.usage);
          reviewUsage = parsed ? { ...parsed, source: "self" } : null;
        } catch {
          reviewUsage = null;
        }
      }
    } catch {
      /* unreadable verdict file scores nothing, so any rubric criterion fails */
    }
    const finalUsage = usage ?? reviewUsage;
    const specs = artifactSpecs(ctx, pre.artifacts);
    const reviewedCriteria: VerdictCriterion[] = verdict.criteria.map((row) => {
      if (pre.citationMode !== "artifact") return row;
      const needsCitation = row.score === 1 && typeof row.citation === "string" && row.citation.trim() !== "";
      if (!needsCitation) return row;
      if (resolvesArtifactCitation(ctx, row.citation, specs)) return row;
      return { ...row, score: 0, citation_unresolved: true };
    });
    const l2Pass = pre.gradedRubric.every((c) => {
      const s = reviewedCriteria.find((x) => x.id === c.id);
      if (!s || s.score !== 1 || typeof s.citation !== "string" || s.citation.trim() === "") return false;
      if (pre.citationMode !== "artifact") return true;
      return resolvesArtifactCitation(ctx, s.citation, specs);
    });
    const checkpointRun = Array.isArray(pre.submittedCriteria);
    const graded = pre.gradedRubric.map((c) => c.id);
    const pass = l1Pass && l2Pass;
    writeFileSync(
      fpath(ctx, "runs", run, "verdict.json"),
      `${JSON.stringify({ pass, l1, l2: reviewedCriteria, ...(checkpointRun ? { checkpoint: true, graded } : {}) }, null, 2)}\n`,
    );
    if (pass && checkpointRun) {
      tx.emit({
        event: "checkpoint_passed", ...base(t), status: "queued", criteria: graded, gate_status: "pass", duration_ms: durationMs ?? null,
        ...(finalUsage ? {
          input_tokens: finalUsage.input_tokens,
          output_tokens: finalUsage.output_tokens,
          cost_usd: finalUsage.cost_usd,
          usage_source: finalUsage.source,
        } : {}),
      });
      return { pass, checkpoint: true };
    }
    if (pass) {
      tx.emit({
        event: "verified_pass", ...base(t), status: "verified_pass", gate_status: "pass", duration_ms: durationMs ?? null,
        ...(finalUsage ? {
          input_tokens: finalUsage.input_tokens,
          output_tokens: finalUsage.output_tokens,
          cost_usd: finalUsage.cost_usd,
          usage_source: finalUsage.source,
        } : {}),
      });
      return { pass };
    }
    tx.emit({
      event: "verified_fail", ...base(t), status: "verified_fail", gate_status: "fail",
      error_code: timedOut ? "CHECK_TIMEOUT" : null, duration_ms: durationMs ?? null,
      ...(finalUsage ? {
        input_tokens: finalUsage.input_tokens,
        output_tokens: finalUsage.output_tokens,
        cost_usd: finalUsage.cost_usd,
        usage_source: finalUsage.source,
      } : {}),
    });
    const blockedStatus = t.tier === "HUMAN" ? "blocked_human" : "blocked_founder";
    const baselineRedEligible = pre.baselineRedMode && !timedOut && l2Pass && allL1FailWith13;
    if (baselineRedEligible) {
      const prevRun = t.attempt > 1 ? `${t.task_id}-a${t.attempt - 1}` : null;
      const consecutiveBaseline = prevRun ? prevAttemptHasBaselineRed(ctx, prevRun) : false;
      tx.emit({
        event: "requeued",
        ...base(t),
        status: consecutiveBaseline ? blockedStatus : "queued",
        error_code: "BASELINE_RED",
      });
      return { pass };
    }
    tx.emit({ event: "requeued", ...base(t), status: t.attempt - t.attempt_base >= 2 ? blockedStatus : "queued" });
    return { pass };
  }, {
    onDuplicate: (events) => {
      const hit = [...events].reverse().find((e) => e.op_id === ctx.opId && (e.event === "checkpoint_passed" || e.event === "verified_pass" || e.event === "verified_fail"));
      return { pass: hit?.event === "checkpoint_passed" || hit?.event === "verified_pass", ...(hit?.event === "checkpoint_passed" ? { checkpoint: true } : {}) };
    },
  });
}

export async function release(ctx: Ctx, run: string, opts: { byChat: boolean; quote?: string; confirm?: string } = { byChat: false }): Promise<void> {
  const pre = mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    requireStatus(t, "verified_pass");
    assertPlanIntact(ctx, t.plan_id);
    const plan = tx.board().plans[t.plan_id];
    const autonomous = plan?.autonomous === true && plan.approved_sha256 !== null && plan.approved_sha256 === plan.latest_sha256;
    return { tier: t.tier, cfg: tx.cfg, autonomous, planQuoteSha256: plan?.quote_sha256 ?? null };
  });

  let proof: ApprovalProof | null = null;
  const humanTier = pre.tier === "FOUNDER" || pre.tier === "HUMAN";
  const autonomousRelease = humanTier && pre.autonomous;
  const what = `Release ${run}`;
  if (humanTier && !autonomousRelease) {
    if (opts.byChat) {
      proof = await humanApprovalProof(ctx, pre.cfg, `Release ${run} (tier ${pre.tier})?`, opts);
      assertConfirm(opts, releaseConfirm(ctx, run), what);
    } else {
      assertConfirm(opts, releaseConfirm(ctx, run), what);
      proof = await humanApprovalProof(ctx, pre.cfg, `Release ${run} (tier ${pre.tier})?`, opts);
    }
  }

  mutate(ctx, (tx) => {
    const t = findByRun(tx, run);
    requireStatus(t, "verified_pass");
    assertPlanIntact(ctx, t.plan_id);
    if (humanTier && !autonomousRelease) assertConfirm(opts, releaseConfirm(ctx, run), what);
    const cmd = tx.cfg.release.command;
    // Reserved for every release.command: 10 = already merged externally, 11 = head moved (needs reverify).
    const code = cmd
      ? (runShell(rewriteSelfEfkCommand(cmd), {
          cwd: ctx.root,
          env: prependOwnExecDirToPath({ ...process.env, EFK_RUN_ID: run, EFK_TASK_ID: t.task_id }),
          stdio: "ignore",
        }).status ?? 1)
      : 0;
    const releaseMeta = autonomousRelease ? { released_via: "autonomous" as const, quote_sha256: pre.planQuoteSha256 } : { quote_sha256: proof?.quote_sha256 };
    if (code === 10) {
      const verifiedHead = readVerifiedHeadSha(ctx, run) ?? readPrHeadSha(ctx, run);
      const mergedHead = readPrHeadSha(ctx, run);
      const headMatches = verifiedHead !== null && mergedHead !== null ? verifiedHead === mergedHead : true;
      tx.emit({
        event: "released", ...base(t), status: "released",
        merged_externally: true,
        head_matches: headMatches,
        error_code: headMatches ? null : "MERGED_UNVERIFIED_HEAD",
        approved_via: proof?.approved_via,
        ...releaseMeta,
      });
      return;
    }
    if (code === 11) {
      tx.emit({ event: "reverify", ...base(t), status: "submitted", ...releaseMeta });
      return;
    }
    if (code === 12) {
      tx.emit({ event: "requeued", ...base(t), status: "queued", error_code: "MERGE_CONFLICT", ...releaseMeta });
      return;
    }
    if (code !== 0) {
      tx.emit({ event: "blocked", ...base(t), status: "blocked", error_code: "RELEASE_HOOK_FAILED", ...releaseMeta });
      throw new EfkError("RELEASE_HOOK_FAILED", `Release hook exited ${code}.`, "Fix the hook, then run `efk pending --json` and `efk unblock <task_id>` with the listed `--confirm` token.");
    }
    tx.emit({ event: "released", ...base(t), status: "released", approved_via: proof?.approved_via, ...releaseMeta });
  });
}

/** Read-only: the board rebuilt from events.jsonl alone. Must equal board.json byte for byte. */
export function resume(ctx: Ctx): string {
  return canonicalJson(replay(readEvents(ctx)));
}

/** Runs the claim-expiry sweep, then prints the derived board. */
export function board(ctx: Ctx): string {
  if (needsMigrate(ctx)) return canonicalJson(replay(readEvents(ctx)));
  return mutate(ctx, (tx) => canonicalJson(tx.board()));
}
