import { existsSync, readFileSync } from "node:fs";
import { fpath, type Ctx } from "../ctx";
import { confirmToken } from "../challenge";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay, type Board, type TaskState } from "../replay";
import { hasPassingPlanReview, readPlanReviewBytes } from "../plan-review";

export type PendingItem = {
  kind: "plan" | "release" | "role" | "blocked";
  id: string;
  summary: string;
  confirm: string;
  command: string;
  reject_command?: string;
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

/** Token for an unblock decision: task id + current blocked status + attempt + last error. */
export function blockedConfirm(task: TaskState): string {
  return sha256(`${task.task_id}\n${task.status}\n${task.attempt}\n${task.last_error ?? ""}`).slice(0, 8);
}

function planSummary(body: string, review: { required: boolean; passed: boolean; reviewer: string | null; notes: number }): string {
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
    ? (review.passed ? `reviewed by ${review.reviewer ?? "(unknown)"}; ${review.notes} notes` : "review pending")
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
  const items: PendingItem[] = [];

  for (const [id, p] of Object.entries(board.plans).sort(([a], [b]) => a.localeCompare(b))) {
    if (!p.plan_body || (p.approved_sha256 !== null && p.approved_sha256 === p.latest_sha256)) continue;
    if (p.rejected_sha256 !== null && p.rejected_sha256 === p.latest_sha256) continue;
    const reviewRequired = cfg.plan_review?.required === true;
    const reviewPassed = hasPassingPlanReview(board, id);
    if (reviewRequired && !reviewPassed) continue;
    const reviewBytes = readPlanReviewBytes(ctx, id, p.latest_sha256);
    const confirm = planConfirm(board, id, reviewBytes);
    items.push({
      kind: "plan",
      id,
      summary: planSummary(p.plan_body, { required: reviewRequired, passed: reviewPassed, reviewer: p.reviewer_model, notes: p.review_note_count }),
      confirm,
      command: `efk approve ${id}${tail(confirm)}`,
      reject_command: `efk reject ${id}${tail(confirm)}`,
    });
  }

  for (const t of Object.values(board.tasks).sort((a, b) => a.task_id.localeCompare(b.task_id))) {
    if (t.status !== "verified_pass" || !t.run_id || (t.tier !== "HUMAN" && t.tier !== "FOUNDER")) continue;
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
    });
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
  return { items };
}

export function formatPending(r: { items: PendingItem[] }): string {
  if (r.items.length === 0) return "Nothing is waiting on a human.\n";
  return `${r.items.map((i) => {
    const reject = i.reject_command ? `\n  $ ${i.reject_command}` : "";
    return `[${i.kind}] ${i.id} (confirm ${i.confirm})\n  ${i.summary}\n  $ ${i.command}${reject}`;
  }).join("\n")}\n`;
}
