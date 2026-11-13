import { existsSync, readFileSync } from "node:fs";
import { fpath, type Ctx } from "../ctx";
import { confirmToken } from "../challenge";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay, type Board, type TaskState } from "../replay";
import { lessonCurrentSha, listLessonFiles, readLesson } from "../lessons";
import { hasPassingPlanReview, readPlanReviewBytes } from "../plan-review";
import { daemonPauseConfirm, readDaemonHeartbeat } from "./daemon";
import { countPlanReviewFailRounds } from "./plan-review";

export type PendingItem = {
  kind: "plan" | "release" | "role" | "workflow" | "lesson" | "blocked" | "paused";
  id: string;
  summary: string;
  confirm: string;
  command: string;
  autonomous_command?: string;
  reject_command?: string;
  cancel_command?: string;
};

type PlanShape = { tier?: unknown; tasks?: { id?: unknown; rubric?: unknown[] }[] };

function readJson(p: string): unknown {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as unknown;
  } catch {
    return null;
  }
}

const readText = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");

const FIELD_LABEL_MAP: Record<string, string> = {
  trigger: "Trigger",
  checkedby: "Checked by",
  checked_by: "Checked by",
  donewhen: "Done when",
  done_when: "Done when",
  shipsto: "Ships to",
  ships_to: "Ships to",
  neverwithoutme: "Never without me",
  never_without_me: "Never without me",
  source: "Source",
  inputs: "Inputs",
  tools: "Tools",
  rules: "Rules",
  exceptions: "Exceptions",
  qualitybar: "Quality bar",
  quality_bar: "Quality bar",
  goodexample: "Good example",
  good_example: "Good example",
  badexample: "Bad example",
  bad_example: "Bad example",
  approvalpoints: "Approval points",
  approval_points: "Approval points",
  cadence: "Cadence",
  role: "Role",
};

function normalizeFieldKey(raw: string): string {
  const norm = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  return FIELD_LABEL_MAP[norm] ?? raw.trim();
}

function parseWorkflowFields(content: string): Map<string, string> {
  const fields = new Map<string, string>();
  if (!content) return fields;
  const lines = content.split("\n");
  let currentKey: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentKey !== null) {
      fields.set(currentKey, currentLines.join("\n").trim());
    }
    currentKey = null;
    currentLines = [];
  };

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      continue;
    }
    const match = /^([A-Za-z][A-Za-z0-9\s_-]*):(.*)$/.exec(line);
    if (match) {
      flush();
      const rawKey = match[1]!.trim();
      currentKey = normalizeFieldKey(rawKey);
      const rest = match[2]!.trim();
      if (rest) currentLines.push(rest);
    } else if (currentKey !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return fields;
}

export function detectWorkflowChangedFields(approvedBody: string, currentBody: string): string[] {
  const approvedMap = parseWorkflowFields(approvedBody);
  const currentMap = parseWorkflowFields(currentBody);
  const changed: string[] = [];

  // Check in current
  for (const [key, val] of currentMap) {
    const prev = approvedMap.get(key);
    if (prev === undefined || prev !== val) {
      changed.push(key);
    }
  }
  // Check for deleted fields
  for (const [key] of approvedMap) {
    if (!currentMap.has(key) && !changed.includes(key)) {
      changed.push(key);
    }
  }

  if (changed.length === 0) {
    // If field map is identical or no fields parsed, fall back to Steps or text
    if (approvedBody.trim() !== currentBody.trim()) {
      changed.push("text");
    }
  }
  return changed;
}

/** Token for a plan: its exact body plus plan review bytes (when present). */
export function planConfirm(board: Board, planId: string, reviewBytes = ""): string {
  return confirmToken(`${board.plans[planId]?.plan_body ?? ""}\n${reviewBytes}`);
}

/** Token for a release: the PR head the engineer recorded plus the verifier's verdict bytes. */
export function releaseConfirm(ctx: Ctx, run: string): string {
  const pr = readJson(fpath(ctx, "artifacts", run, "pr.json")) as { head_sha?: unknown } | null;
  const head = typeof pr?.head_sha === "string" ? pr.head_sha : "";
  return confirmToken(`${head}\n${readText(fpath(ctx, "runs", run, "verdict.json"))}`);
}

/** Token for a role prompt: the current prompt file bytes. */
export function roleConfirm(ctx: Ctx, roleId: string): string {
  return confirmToken(readText(fpath(ctx, "roles", `${roleId}.md`)));
}

/** Token for a workflow file: the current workflow file bytes. */
export function workflowConfirm(ctx: Ctx, workflowId: string): string {
  return confirmToken(readText(fpath(ctx, "workflows", `${workflowId}.md`)));
}

/** Token for a lesson file: the current lesson file bytes. */
export function lessonConfirm(ctx: Ctx, role: string, lessonId: string): string {
  return confirmToken(readText(fpath(ctx, "lessons", role, `${lessonId}.md`)));
}

/** Token for an unblock decision: task id + current blocked status + attempt + last error. */
export function blockedConfirm(task: TaskState): string {
  return sha256(`${task.task_id}\n${task.status}\n${task.attempt}\n${task.last_error ?? ""}`).slice(0, 8);
}

function planSummary(body: string, review: { required: boolean; passed: boolean; reviewer: string | null; notes: number; capReached: boolean }): string {
  let plan: PlanShape | null = null;
  try {
    plan = Bun.YAML.parse(body) as PlanShape;
  } catch {
    plan = null;
  }
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const ids = tasks.map((t) => String(t.id ?? "?")).join(", ");
  const rubric = tasks.reduce((n, t) => n + (Array.isArray(t.rubric) ? t.rubric.length : 0), 0);
  const tier = typeof plan?.tier === "string" ? plan.tier : "?";
  const reviewPart = review.required
    ? (review.passed ? `reviewed by ${review.reviewer ?? "(unknown)"}; ${review.notes} notes` : (review.capReached ? "review cap reached" : "review pending"))
    : "review not required";
  return `tier ${tier}; tasks: ${ids || "(none)"}; ${rubric} rubric criteria; ${reviewPart}`;
}

function releaseSummary(ctx: Ctx, run: string, tier: string): string {
  const pr = readJson(fpath(ctx, "artifacts", run, "pr.json")) as { number?: unknown; branch?: unknown; head_sha?: unknown } | null;
  const v = readJson(fpath(ctx, "runs", run, "verdict.json")) as { pass?: unknown; l2?: { score?: unknown }[] } | null;
  const prPart = pr ? `PR #${String(pr.number ?? "?")} ${String(pr.branch ?? "?")} @ ${String(pr.head_sha ?? "?").slice(0, 12)}` : "no pr.json";
  const crit = Array.isArray(v?.l2) ? v.l2 : [];
  const passed = crit.filter((c) => c.score === 1).length;
  const verdict = v ? `verdict ${v.pass === true ? "pass" : "fail"} (${passed}/${crit.length} criteria)` : "no verdict";
  return `tier ${tier}; ${prPart}; ${verdict}`;
}

/** Read-only: every decision that is waiting on a human, with the exact command to run once they say yes. */
export function pending(ctx: Ctx): { items: PendingItem[] } {
  const cfg = loadConfig(ctx);
  const board = replay(readEvents(ctx));
  const chat = cfg.approval === "chat";
  const tail = (confirm: string) => (chat ? ` --by-chat --quote "<human's exact words>" --confirm ${confirm}` : ` --confirm ${confirm}`);
  const cancelTail = chat ? " --by-chat --quote \"<human's exact words>\"" : "";
  const items: PendingItem[] = [];

  for (const [id, p] of Object.entries(board.plans).sort(([a], [b]) => a.localeCompare(b))) {
    if (!p.plan_body || (p.approved_sha256 !== null && p.approved_sha256 === p.latest_sha256)) continue;
    if (p.rejected_sha256 !== null && p.rejected_sha256 === p.latest_sha256) continue;
    const reviewRequired = cfg.plan_review?.required === true;
    const reviewPassed = hasPassingPlanReview(board, id);
    const maxRounds = cfg.plan_review?.max_rounds;
    const failRounds = countPlanReviewFailRounds(ctx, id);
    const capReached = typeof maxRounds === "number" && failRounds >= maxRounds;
    if (reviewRequired && !reviewPassed && !capReached) continue;
    const reviewBytes = readPlanReviewBytes(ctx, id, p.latest_sha256);
    const confirm = planConfirm(board, id, reviewBytes);
    items.push({
      kind: "plan",
      id,
      summary: planSummary(p.plan_body, { required: reviewRequired, passed: reviewPassed, reviewer: p.reviewer_model, notes: p.review_note_count, capReached }),
      confirm,
      command: `efk approve ${id}${tail(confirm)}`,
      ...(cfg.autonomy.allow ? { autonomous_command: `efk approve ${id} --autonomous${tail(confirm)}` } : {}),
      reject_command: `efk reject ${id}${tail(confirm)}`,
    });
  }

  for (const t of Object.values(board.tasks).sort((a, b) => a.task_id.localeCompare(b.task_id))) {
    if (t.status !== "verified_pass" || !t.run_id || (t.tier !== "HUMAN" && t.tier !== "FOUNDER")) continue;
    if (board.plans[t.plan_id]?.autonomous === true) continue;
    const confirm = releaseConfirm(ctx, t.run_id);
    items.push({
      kind: "release",
      id: t.run_id,
      summary: releaseSummary(ctx, t.run_id, t.tier),
      confirm,
      command: `efk release ${t.run_id}${tail(confirm)}`,
      reject_command: `efk reject ${t.run_id}${tail(confirm)}`,
    });
  }

  for (const t of Object.values(board.tasks).sort((a, b) => a.task_id.localeCompare(b.task_id))) {
    if (t.status !== "blocked" && t.status !== "blocked_founder" && t.status !== "blocked_human") continue;
    const confirm = blockedConfirm(t);
    items.push({
      kind: "blocked",
      id: t.task_id,
      summary: `status ${t.status}; attempts ${t.attempt}; last_error ${t.last_error ?? "(none)"}`,
      confirm,
      command: `efk unblock ${t.task_id}${tail(confirm)}`,
      cancel_command: `efk cancel ${t.task_id} --reason "<why>"${cancelTail}`,
    });
  }

  const daemonHb = readDaemonHeartbeat(ctx);
  if (daemonHb) {
    const confirm = daemonPauseConfirm(daemonHb);
    for (const [roleId, roleState] of Object.entries(daemonHb.roles ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (roleState.paused !== "REPEATED_FAILURES") continue;
      items.push({
        kind: "paused",
        id: roleId,
        summary: `role paused: ${roleState.paused}; failures ${roleState.failures}`,
        confirm,
        command: `efk daemon resume ${roleId}${tail(confirm)}`,
      });
    }
    if (daemonHb.paused === "BUDGET_EXCEEDED") {
      items.push({
        kind: "paused",
        id: "budget",
        summary: "daemon paused: BUDGET_EXCEEDED",
        confirm,
        command: `efk daemon resume budget${tail(confirm)}`,
      });
    }
  }

  for (const r of cfg.roles.filter((x) => x.stage === "PRODUCE")) {
    const p = fpath(ctx, "roles", `${r.id}.md`);
    if (!existsSync(p)) continue;
    const entry = board.roles[r.id];
    // Same gate as `efk next`: a role is gated once it has an approval or skill references.
    const gated = Boolean(entry?.approved_sha256) || Object.keys(entry?.references ?? {}).length > 0;
    if (!entry || !gated || entry.approved_sha256 === sha256(readFileSync(p, "utf8"))) continue;
    const refs = Object.entries(entry.references).map(([s, ref]) => `${s}@${ref.sha.slice(0, 7)}`).sort();
    const confirm = roleConfirm(ctx, r.id);
    items.push({
      kind: "role", id: r.id,
      summary: `prompt ${entry.approved_sha256 ? "changed since approval" : "not approved yet"} (see \`efk roles diff ${r.id}\`); refs: ${refs.join(", ") || "(none)"}`,
      confirm, command: `efk roles approve ${r.id}${tail(confirm)}`,
    });
  }

  const lessonRefs = listLessonFiles(ctx);
  for (const ref of lessonRefs) {
    const currentSha = lessonCurrentSha(ctx, ref.role, ref.id);
    const entry = board.lessons?.[ref.role]?.[ref.id];
    if (entry?.reverted) continue;
    if (entry?.approved_sha256 && currentSha && entry.approved_sha256 === currentSha) continue;
    const confirm = lessonConfirm(ctx, ref.role, ref.id);
    let lesson;
    try {
      lesson = readLesson(ctx, ref.role, ref.id);
    } catch {
      continue;
    }
    items.push({
      kind: "lesson",
      id: `${ref.role}/${ref.id}`,
      summary: `${ref.role}: ${lesson.ruleLine}; sources: ${lesson.sources.length}`,
      confirm,
      command: `efk lessons approve ${ref.role}/${ref.id}${tail(confirm)}`,
      reject_command: `efk lessons revert ${ref.role}/${ref.id} --reason "<why>"${tail(confirm)}`,
    });
  }

  const workflowsDir = fpath(ctx, "workflows");
  if (existsSync(workflowsDir)) {
    let files: string[] = [];
    try {
      files = Array.from(new Bun.Glob("*.md").scanSync({ cwd: workflowsDir })).sort();
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = f.replace(/\.md$/, "");
      const fullPath = fpath(ctx, "workflows", f);
      const content = readFileSync(fullPath, "utf8");
      const currentSha = sha256(content);
      const entry = board.workflows[id];
      if (entry && entry.approved_sha256 === currentSha) continue;

      const versionPart = entry && entry.version > 0 ? `version ${entry.version}` : "version new";
      const changed = detectWorkflowChangedFields(entry?.approved_body ?? "", content);
      const changedPart = changed.length > 0 ? `changed fields: ${changed.join(", ")}` : "changed fields: (none)";
      const confirm = workflowConfirm(ctx, id);
      items.push({
        kind: "workflow",
        id,
        summary: `${versionPart}; ${changedPart}`,
        confirm,
        command: `efk workflows approve ${id}${tail(confirm)}`,
      });
    }
  }
  return { items };
}

export function formatPending(r: { items: PendingItem[] }): string {
  if (r.items.length === 0) return "Nothing is waiting on a human.\n";
  return `${r.items.map((i) => {
    const reject = i.reject_command ? `\n  $ ${i.reject_command}` : "";
    const cancel = i.cancel_command ? `\n  $ ${i.cancel_command}` : "";
    return `[${i.kind}] ${i.id} (confirm ${i.confirm})\n  ${i.summary}\n  $ ${i.command}${reject}${cancel}`;
  }).join("\n")}\n`;
}
