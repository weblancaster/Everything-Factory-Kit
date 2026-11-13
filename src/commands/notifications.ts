import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay } from "../replay";
import { scrubString } from "../scrub";
import { spendInCurrentWindows } from "../usage";
import { failReason } from "../watch/model";
import { readDaemonHeartbeat } from "./daemon";
import { countPlanReviewFailRounds } from "./plan-review";
import { pending } from "./pending";

export type NotificationItem = {
  key: string;
  kind: "plan" | "release" | "blocked" | "paused" | "role" | "workflow";
  id: string;
  title: string;
  body: string;
  since: string;
  link: string;
};

export function notificationKey(kind: string, id: string, confirm: string): string {
  return sha256(`${kind}:${id}:${confirm}`).slice(0, 16);
}

function shortenMiddle(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return "…";
  const keep = maxLen - 1;
  const left = Math.ceil(keep / 2);
  const right = Math.floor(keep / 2);
  return `${s.slice(0, left)}…${s.slice(s.length - right)}`;
}

function sanitizeBody(body: string, confirm: string): string {
  let out = scrubString(body);
  if (confirm) out = out.split(confirm).join("");
  out = out.replace(/--confirm\s+\S+/g, "");
  out = out.replace(/\befk\s/gi, "");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/\s+([,;:.!?\)])/g, "$1");
  return out;
}

function blockedBody(taskId: string, attempt: number, reasonRaw: string): string {
  let id = taskId;
  let reason = scrubString(reasonRaw);
  const mk = () => `${id} stopped after ${attempt} attempts: ${reason}.`;
  let body = mk();
  if (body.length <= 140) return body;

  const prefixLen = `${id} stopped after ${attempt} attempts: `.length;
  const budget = 140 - prefixLen - 1;
  if (budget <= 1) reason = "…";
  else if (reason.length > budget) reason = `${reason.slice(0, Math.max(0, budget - 1))}…`;

  body = mk();
  if (body.length <= 140) return body;

  const suffixLen = ` stopped after ${attempt} attempts: ${reason}.`.length;
  const idBudget = Math.max(1, 140 - suffixLen);
  id = shortenMiddle(id, idBudget);
  body = mk();
  return body.length <= 140 ? body : `${body.slice(0, 139)}…`;
}

function toSinceTs(raw: string | null | undefined): string {
  if (!raw || Number.isNaN(Date.parse(raw))) return "1970-01-01T00:00:00.000Z";
  return raw;
}

function fileMtimeIso(path: string): string {
  if (!existsSync(path)) return "1970-01-01T00:00:00.000Z";
  return new Date(statSync(path).mtimeMs).toISOString();
}

export function notifications(ctx: Ctx): { items: NotificationItem[] } {
  const cfg = loadConfig(ctx);
  const events = readEvents(ctx);
  const board = replay(events);
  const rows = pending(ctx).items;

  const planAddedTs = new Map<string, string>();
  const taskStatusTs = new Map<string, string>();
  for (const e of events) {
    if (e.event === "plan_added" && e.plan_id && !planAddedTs.has(e.plan_id)) planAddedTs.set(e.plan_id, e.ts);
    if (e.task_id && e.status) {
      taskStatusTs.set(`${e.task_id}\u0000${e.status}`, e.ts);
    }
  }

  const hb = readDaemonHeartbeat(ctx);

  const items: NotificationItem[] = rows.map((row) => {
    let title = "";
    let body = "";
    let since = "1970-01-01T00:00:00.000Z";

    if (row.kind === "plan") {
      const plan = board.plans[row.id];
      const reviewRequired = cfg.plan_review?.required === true;
      const reviewPassed = Boolean(plan && plan.review_verdict === "pass" && plan.reviewed_sha256 === plan.latest_sha256);
      const maxRounds = cfg.plan_review?.max_rounds;
      const failRounds = countPlanReviewFailRounds(ctx, row.id);
      const capReached = typeof maxRounds === "number" && failRounds >= maxRounds;
      if (reviewRequired && !reviewPassed && capReached) {
        title = "Plan needs your decision";
        body = `${row.id} failed review ${failRounds} times. Open it to see the findings.`;
      } else {
        title = "Plan ready for approval";
        body = `${row.id} passed review. Open it to read the plan and approve.`;
      }
      since = toSinceTs(planAddedTs.get(row.id));
    } else if (row.kind === "release") {
      title = "Ready to release";
      const task = Object.values(board.tasks).find((t) => t.run_id === row.id);
      const taskId = task?.task_id ?? row.id;
      const prPath = fpath(ctx, "artifacts", row.id, "pr.json");
      let prNum: number | null = null;
      if (existsSync(prPath)) {
        try {
          const parsed = JSON.parse(readFileSync(prPath, "utf8")) as { number?: unknown };
          prNum = typeof parsed.number === "number" ? parsed.number : null;
        } catch {
          prNum = null;
        }
      }
      body = prNum !== null
        ? `${taskId} passed all checks. PR #${prNum} is ready to merge.`
        : `${taskId} passed all checks. Its output is ready to release.`;
      since = task ? toSinceTs(taskStatusTs.get(`${task.task_id}\u0000${task.status}`)) : "1970-01-01T00:00:00.000Z";
    } else if (row.kind === "blocked") {
      title = "Task stopped";
      const task = board.tasks[row.id];
      const reason = failReason(ctx.root, task?.run_id ?? null, task?.last_error ?? "unknown");
      body = blockedBody(row.id, task?.attempt ?? 0, reason);
      since = task ? toSinceTs(taskStatusTs.get(`${task.task_id}\u0000${task.status}`)) : "1970-01-01T00:00:00.000Z";
    } else if (row.kind === "paused") {
      since = toSinceTs(hb?.last_tick_at);
      if (row.id === "budget") {
        title = "Factory paused: budget reached";
        const spend = spendInCurrentWindows(events, ctx.now());
        const dailyLimit = cfg.budgets.daily_usd;
        const weeklyLimit = cfg.budgets.weekly_usd;
        const dailyHit = typeof dailyLimit === "number" && spend.day_usd >= dailyLimit;
        const useDaily = dailyHit;
        const limit = useDaily ? dailyLimit : weeklyLimit;
        if (typeof limit === "number") {
          const spendNow = useDaily ? spend.day_usd : spend.week_usd;
          body = `Builds are paused until you resume. Spend so far: $${spendNow.toFixed(2)} of $${limit.toFixed(2)} (${useDaily ? "daily" : "weekly"}).`;
        } else {
          body = "Builds are paused until you resume.";
        }
      } else {
        const failures = hb?.roles?.[row.id]?.failures ?? 0;
        title = `${row.id} paused`;
        body = `It failed ${failures} times in a row. Builds for this role are paused.`;
      }
    } else if (row.kind === "role") {
      title = "Role prompt changed";
      body = `The ${row.id} prompt changed and needs your approval.`;
      since = fileMtimeIso(join(fpath(ctx), "roles", `${row.id}.md`));
    } else {
      title = "Workflow changed";
      body = `${row.id} changed and needs your approval.`;
      since = fileMtimeIso(join(fpath(ctx), "workflows", `${row.id}.md`));
    }

    const cleanBody = sanitizeBody(body, row.confirm);
    return {
      key: notificationKey(row.kind, row.id, row.confirm),
      kind: row.kind,
      id: row.id,
      title,
      body: cleanBody,
      since,
      link: `#open=${row.kind}:${encodeURIComponent(row.id)}`,
    };
  });

  items.sort((a, b) => {
    const t = Date.parse(a.since) - Date.parse(b.since);
    if (t !== 0) return t;
    return a.key.localeCompare(b.key);
  });

  return { items };
}

export function formatNotifications(result: { items: NotificationItem[] }): string {
  if (result.items.length === 0) return "Nothing needs you.\n";
  return `${result.items.map((i) => `${i.title}: ${i.body}`).join("\n")}\n`;
}
