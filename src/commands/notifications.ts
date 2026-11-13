import { existsSync, readFileSync, statSync } from "node:fs";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { planReviewPath } from "../plan-review";
import { replay } from "../replay";
import { scrubString } from "../scrub";
import { spendInCurrentWindows } from "../usage";
import { countPlanReviewFailRounds } from "./plan-review";
import { readDaemonHeartbeat } from "./daemon";
import { pending, type PendingItem } from "./pending";
import { failReason } from "../watch/model";

type NotificationKind = PendingItem["kind"];

export type NotificationItem = {
  key: string;
  kind: NotificationKind;
  id: string;
  title: string;
  body: string;
  since: string;
  link: string;
};

export type NotificationsResult = { items: NotificationItem[] };

const MAX_TITLE = 40;
const MAX_BODY = 140;

function safeIso(ts: string | null | undefined): string {
  if (!ts) return new Date(0).toISOString();
  return Number.isNaN(Date.parse(ts)) ? new Date(0).toISOString() : ts;
}

function shortenMiddle(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return "…";
  if (maxLen === 2) return `${value.slice(0, 1)}…`;
  const left = Math.ceil((maxLen - 1) / 2);
  const right = Math.floor((maxLen - 1) / 2);
  return `${value.slice(0, left)}…${value.slice(value.length - right)}`;
}

function truncateEnd(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  if (maxLen <= 1) return "…";
  return `${value.slice(0, maxLen - 1)}…`;
}

function sanitizeBody(body: string, confirm: string): string {
  let out = scrubString(body);
  if (confirm) out = out.split(confirm).join("[REDACTED]");
  out = out.replace(/--confirm\s+\S+/g, "");
  out = out.replace(/efk\s/gi, "");
  out = out.replace(/\s+/g, " ").trim();
  return out;
}

function bodyWithBoundedReason(taskId: string, attempt: number, reason: string): string {
  const base = `${taskId} stopped after ${attempt} attempts: `;
  let renderedReason = reason;
  let body = `${base}${renderedReason}.`;
  if (body.length > MAX_BODY) {
    const reasonMax = Math.max(1, MAX_BODY - base.length - 1);
    renderedReason = truncateEnd(renderedReason, reasonMax);
    body = `${base}${renderedReason}.`;
  }
  if (body.length > MAX_BODY) {
    const overBy = body.length - MAX_BODY;
    const shortTaskId = shortenMiddle(taskId, Math.max(3, taskId.length - overBy));
    body = `${shortTaskId} stopped after ${attempt} attempts: ${renderedReason}.`;
    if (body.length > MAX_BODY) body = truncateEnd(body, MAX_BODY);
  }
  return body;
}

function titleBounded(title: string): string {
  return title.length <= MAX_TITLE ? title : shortenMiddle(title, MAX_TITLE);
}

function bodyBounded(body: string, id: string): string {
  if (body.length <= MAX_BODY) return body;
  const shortId = shortenMiddle(id, Math.max(6, Math.floor(id.length * 0.6)));
  const withShortId = body.replace(id, shortId);
  if (withShortId.length <= MAX_BODY) return withShortId;
  return truncateEnd(withShortId, MAX_BODY);
}

function planSince(ctx: Ctx, planId: string): string {
  const event = readEvents(ctx).find((e) => e.event === "plan_added" && e.plan_id === planId);
  return safeIso(event?.ts);
}

function taskStatusSince(ctx: Ctx, taskId: string, statuses: readonly string[]): string {
  const events = readEvents(ctx);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (!e || e.task_id !== taskId) continue;
    if (statuses.includes(e.event) || (typeof e.status === "string" && statuses.includes(e.status))) return safeIso(e.ts);
  }
  return new Date(0).toISOString();
}

function releaseSince(ctx: Ctx, runId: string): string {
  const events = readEvents(ctx);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (!e || e.run_id !== runId) continue;
    if (e.event === "verified_pass" || e.status === "verified_pass") return safeIso(e.ts);
  }
  return new Date(0).toISOString();
}

function mtimeIso(path: string): string {
  try {
    return new Date(statSync(path).mtimeMs).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

function releaseBody(ctx: Ctx, runId: string, taskIdFallback: string): string {
  const p = fpath(ctx, "artifacts", runId, "pr.json");
  if (existsSync(p)) {
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as { number?: unknown };
      if (typeof parsed.number === "number") return `${taskIdFallback} passed all checks. PR #${parsed.number} is ready to merge.`;
    } catch {
      // fall through
    }
  }
  return `${taskIdFallback} passed all checks. Its output is ready to release.`;
}

function buildCopy(ctx: Ctx, item: PendingItem): { title: string; body: string; since: string } {
  const cfg = loadConfig(ctx);
  const board = replay(readEvents(ctx));

  if (item.kind === "plan") {
    const maxRounds = cfg.plan_review?.max_rounds;
    const rounds = countPlanReviewFailRounds(ctx, item.id);
    const capReached = typeof maxRounds === "number" && rounds >= maxRounds;
    if (capReached) {
      return {
        title: "Plan needs your decision",
        body: `${item.id} failed review ${rounds} times. Open it to see the findings.`,
        since: planSince(ctx, item.id),
      };
    }
    return {
      title: "Plan ready for approval",
      body: `${item.id} passed review. Open it to read the plan and approve.`,
      since: planSince(ctx, item.id),
    };
  }

  if (item.kind === "release") {
    const task = Object.values(board.tasks).find((t) => t.run_id === item.id);
    const taskId = task?.task_id ?? item.id;
    return {
      title: "Ready to release",
      body: releaseBody(ctx, item.id, taskId),
      since: releaseSince(ctx, item.id),
    };
  }

  if (item.kind === "blocked") {
    const task = board.tasks[item.id];
    const reasonRaw = failReason(ctx.root, task?.run_id ?? null, task?.last_error ?? null);
    const cleanReason = sanitizeBody(reasonRaw, item.confirm);
    return {
      title: "Task stopped",
      body: bodyWithBoundedReason(item.id, task?.attempt ?? 0, cleanReason),
      since: taskStatusSince(ctx, item.id, ["blocked", "blocked_founder", "blocked_human"]),
    };
  }

  if (item.kind === "paused") {
    const heartbeat = readDaemonHeartbeat(ctx);
    if (item.id === "budget") {
      const dailyLimit = cfg.budgets?.daily_usd;
      const weeklyLimit = cfg.budgets?.weekly_usd;
      const hasBudget = typeof dailyLimit === "number" || typeof weeklyLimit === "number";
      let body = "Builds are paused until you resume.";
      if (hasBudget) {
        const spend = spendInCurrentWindows(readEvents(ctx), ctx.now());
        const isDaily = typeof dailyLimit === "number" && spend.day_usd >= dailyLimit;
        const limit = isDaily ? dailyLimit : weeklyLimit;
        const amount = isDaily ? spend.day_usd : spend.week_usd;
        const window = isDaily ? "daily" : "weekly";
        if (typeof limit === "number") {
          body = `Builds are paused until you resume. Spend so far: $${amount.toFixed(2)} of $${limit.toFixed(2)} (${window}).`;
        }
      }
      return {
        title: "Factory paused: budget reached",
        body,
        since: safeIso(heartbeat?.last_tick_at),
      };
    }

    const failures = heartbeat?.roles?.[item.id]?.failures ?? 0;
    return {
      title: `${item.id} paused`,
      body: `It failed ${failures} times in a row. Builds for this role are paused.`,
      since: safeIso(heartbeat?.last_tick_at),
    };
  }

  if (item.kind === "role") {
    return {
      title: "Role prompt changed",
      body: `The ${item.id} prompt changed and needs your approval.`,
      since: mtimeIso(fpath(ctx, "roles", `${item.id}.md`)),
    };
  }

  if (item.kind === "lesson") {
    return {
      title: "Lesson waiting",
      body: `${item.id} needs your approval decision.`,
      since: mtimeIso(fpath(ctx, "lessons", `${item.id}.md`)),
    };
  }

  return {
    title: "Workflow changed",
    body: `${item.id} changed and needs your approval.`,
    since: mtimeIso(fpath(ctx, "workflows", `${item.id}.md`)),
  };
}

export function notifications(ctx: Ctx): NotificationsResult {
  const rows = pending(ctx).items.map((item) => {
    const copy = buildCopy(ctx, item);
    const title = titleBounded(copy.title);
    const body = bodyBounded(sanitizeBody(copy.body, item.confirm), item.id);
    return {
      key: sha256(`${item.kind}:${item.id}:${item.confirm}`).slice(0, 16),
      kind: item.kind,
      id: item.id,
      title,
      body,
      since: safeIso(copy.since),
      link: `#open=${item.kind}:${encodeURIComponent(item.id)}`,
    } satisfies NotificationItem;
  });

  rows.sort((a, b) => {
    const at = Date.parse(a.since);
    const bt = Date.parse(b.since);
    if (at !== bt) return at - bt;
    return a.key.localeCompare(b.key);
  });

  return { items: rows };
}

export function formatNotifications(result: NotificationsResult): string {
  if (result.items.length === 0) return "Nothing needs you.\n";
  return `${result.items.map((item) => `${item.title}: ${item.body}`).join("\n")}\n`;
}

export function readPlanReviewSummary(ctx: Ctx, planId: string): { verdict: string; reviewer: string | null; findings: Array<{ id: string; severity: string; text: string }> } | null {
  const board = replay(readEvents(ctx));
  const plan = board.plans[planId];
  if (!plan?.latest_sha256 || !plan.review_verdict) return null;
  const p = planReviewPath(ctx, planId, plan.latest_sha256);
  if (!p || !existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { findings?: unknown };
    const findings = Array.isArray(parsed.findings)
      ? parsed.findings
        .filter((f): f is { id: string; severity: string; text: string } => {
          if (typeof f !== "object" || f === null || Array.isArray(f)) return false;
          const row = f as Record<string, unknown>;
          return typeof row.id === "string" && typeof row.severity === "string" && typeof row.text === "string";
        })
        .map((f) => ({ id: f.id, severity: f.severity, text: f.text }))
      : [];
    return { verdict: plan.review_verdict, reviewer: plan.reviewer_model, findings };
  } catch {
    return null;
  }
}
