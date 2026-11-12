import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { readEvents, type Envelope } from "../events";
import { pending } from "./pending";
import { replay, type Board, type TaskStatus } from "../replay";
import type { Config } from "../config";

export type WaitChange = {
  seq: number;
  ts: string;
  task_id: string | null;
  plan_id: string | null;
  event: string;
  from: TaskStatus | null;
  to: TaskStatus | null;
  pr: number | null;
  needs_human: boolean;
};

export type WaitResult = {
  cursor: number;
  timed_out: boolean;
  changes: WaitChange[];
  pending: { kind: string; id: string; summary: string }[];
};

type WaitOptions = {
  since?: number;
  timeoutSec?: number;
  onlyHuman?: boolean;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPrNumber(ctx: Ctx, runId: string | null): number | null {
  if (!runId) return null;
  const p = join(fpath(ctx, "artifacts"), runId, "pr.json");
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { number?: unknown };
    return Number.isInteger(parsed.number) ? (parsed.number as number) : null;
  } catch {
    return null;
  }
}

function planStatus(board: Board, planId: string, cfg: Config): "pending_review" | "pending_approval" | "approved" | "rejected" | null {
  const p = board.plans[planId];
  if (!p || !p.latest_sha256) return null;
  if (p.rejected_sha256 && p.rejected_sha256 === p.latest_sha256) return "rejected";
  if (p.approved_sha256 && p.approved_sha256 === p.latest_sha256) return "approved";
  if (cfg.plan_review?.required === true) {
    return p.review_verdict === "pass" ? "pending_approval" : "pending_review";
  }
  return "pending_approval";
}

function needsHuman(change: { taskId: string | null; planId: string | null; event: Envelope; fromPlan: ReturnType<typeof planStatus>; toPlan: ReturnType<typeof planStatus>; after: Board }): boolean {
  if (change.taskId) {
    const task = change.after.tasks[change.taskId];
    if (!task) return false;
    if (task.status === "blocked" || task.status === "blocked_human" || task.status === "blocked_founder") return true;
    if (change.event.event === "verified_pass" && task.status === "verified_pass") {
      const tier = task.tier;
      const autonomous = change.after.plans[task.plan_id]?.autonomous === true;
      if ((tier === "HUMAN" || tier === "FOUNDER") && !autonomous) return true;
    }
    return false;
  }
  if (change.planId) return change.fromPlan !== "pending_approval" && change.toPlan === "pending_approval";
  return false;
}

function collectChanges(ctx: Ctx, cfg: Config, allEvents: Envelope[], since: number, cursor: number): WaitChange[] {
  const base = allEvents.filter((e) => e.seq <= since);
  const delta = allEvents.filter((e) => e.seq > since && e.seq <= cursor);
  const changes: WaitChange[] = [];
  let prefix = base;
  let before = replay(prefix);

  for (const e of delta) {
    prefix = [...prefix, e];
    const after = replay(prefix);

    const taskId = e.task_id;
    const planId = e.plan_id;
    const fromTask = taskId ? (before.tasks[taskId]?.status ?? null) : null;
    const toTask = taskId ? (after.tasks[taskId]?.status ?? null) : null;
    const fromPlan = planId ? planStatus(before, planId, cfg) : null;
    const toPlan = planId ? planStatus(after, planId, cfg) : null;
    const taskChanged = taskId !== null && fromTask !== toTask;
    const planChanged = planId !== null && fromPlan !== toPlan;

    if (taskChanged || planChanged) {
      const runId = taskId ? (e.run_id ?? after.tasks[taskId]?.run_id ?? null) : null;
      const withNeeds = needsHuman({ taskId: taskChanged ? taskId : null, planId: taskChanged ? null : (planChanged ? planId : null), event: e, fromPlan, toPlan, after });
      changes.push({
        seq: e.seq,
        ts: e.ts,
        task_id: taskChanged ? taskId : null,
        plan_id: taskChanged ? null : (planChanged ? planId : null),
        event: e.event,
        from: taskChanged ? fromTask : null,
        to: taskChanged ? toTask : null,
        pr: taskChanged ? readPrNumber(ctx, runId) : null,
        needs_human: withNeeds,
      });
    }
    before = after;
  }
  return changes;
}

export function formatWaitText(result: WaitResult): string {
  const lines: string[] = [];
  if (result.timed_out && result.changes.length === 0) {
    lines.push("timed out");
  } else {
    for (const c of result.changes) {
      const id = c.task_id ?? c.plan_id ?? "-";
      let line = `${c.seq} ${id} ${c.from ?? "-"} -> ${c.to ?? "-"}`;
      if (c.pr !== null) line += ` PR #${c.pr}`;
      if (c.needs_human) line += " needs you";
      lines.push(line);
    }
  }
  lines.push(`cursor ${result.cursor}`);
  return `${lines.join("\n")}\n`;
}

export async function waitForFactory(ctx: Ctx, cfg: Config, opts: WaitOptions): Promise<WaitResult> {
  const timeoutSecRaw = opts.timeoutSec ?? 1800;
  if (!Number.isInteger(timeoutSecRaw) || timeoutSecRaw < 1 || timeoutSecRaw > 86400) {
    throw new EfkError("USAGE", "invalid --timeout", "Pass an integer in range 1..86400.");
  }

  const eventsPath = fpath(ctx, "events.jsonl");
  if (!existsSync(eventsPath)) throw new EfkError("NOT_INITIALIZED", `${eventsPath} not found`, "Run `efk init --from <draft>` first.");
  let events = readEvents(ctx);
  const lastSeq = events.at(-1)?.seq ?? 0;
  const since = opts.since ?? lastSeq;
  if (!Number.isInteger(since) || since < 0) throw new EfkError("USAGE", "invalid --since", "Pass a non-negative integer seq.");
  if (since > lastSeq) throw new EfkError("USAGE", `--since ${since} is greater than last seq ${lastSeq}`, "Use --since at or below the current last seq.");

  const deadline = Date.now() + timeoutSecRaw * 1000;
  const changes: WaitChange[] = [];
  let cursor = since;
  let timedOut = false;

  for (;;) {
    events = readEvents(ctx);
    const latest = events.at(-1)?.seq ?? 0;
    if (latest > cursor) {
      const found = collectChanges(ctx, cfg, events, cursor, latest);
      changes.push(...found);
      cursor = latest;
      if (!opts.onlyHuman || changes.some((c) => c.needs_human)) break;
    }

    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    await sleep(250);
  }

  const p = pending(ctx).items.map((i) => ({ kind: i.kind, id: i.id, summary: i.summary }));
  return { cursor, timed_out: timedOut, changes, pending: p };
}
