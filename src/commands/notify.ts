import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig, type NotifyConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { pending, type PendingItem } from "./pending";
import { notify, type NotifyOptions } from "../notify";

export type NotifyState = {
  seen: string[]; // "<kind>:<id>:<confirm>"
  last_digest_date?: string; // "YYYY-MM-DD"
};

export type NotifyResult = {
  ok: boolean;
  test?: boolean;
  quiet_hours_active?: boolean;
  sent: number;
  new_items: number;
  unseen_remaining?: number;
};

export function isQuietHours(now: Date, quietHoursRange?: string): boolean {
  if (!quietHoursRange) return false;
  const match = /^(\d{2})-(\d{2})$/.exec(quietHoursRange.trim());
  if (!match) return false;
  const start = parseInt(match[1]!, 10);
  const end = parseInt(match[2]!, 10);
  const currentHour = now.getHours();

  if (start === end) {
    return false;
  }
  if (start < end) {
    // e.g. 09-17: quiet during 9..16
    return currentHour >= start && currentHour < end;
  }
  // e.g. 22-08: quiet during >= 22 or < 8
  return currentHour >= start || currentHour < end;
}

export function isDigestTime(now: Date, digestAt = "09:00"): boolean {
  const [hhStr, mmStr] = digestAt.split(":");
  const targetHh = parseInt(hhStr ?? "9", 10);
  const targetMm = parseInt(mmStr ?? "0", 10);
  const currentHh = now.getHours();
  const currentMm = now.getMinutes();

  return currentHh > targetHh || (currentHh === targetHh && currentMm >= targetMm);
}

export function readNotifyState(ctx: Ctx): NotifyState {
  const p = fpath(ctx, "notify-state.json");
  if (!existsSync(p)) {
    return { seen: [] };
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<NotifyState>;
    const seen = Array.isArray(raw.seen)
      ? raw.seen.filter((x): x is string => typeof x === "string")
      : [];
    const last_digest_date =
      typeof raw.last_digest_date === "string" ? raw.last_digest_date : undefined;
    return { seen, ...(last_digest_date ? { last_digest_date } : {}) };
  } catch {
    return { seen: [] };
  }
}

export function writeNotifyState(ctx: Ctx, state: NotifyState): void {
  const p = fpath(ctx, "notify-state.json");
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, p);
}

export function itemNotifyKey(item: PendingItem): string {
  return `${item.kind}:${item.id}:${item.confirm}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizeSummaryForNotification(summary: string, confirm: string): string {
  let out = summary;
  // Remove inline command/code spans first.
  out = out.replace(/`[^`]*`/g, "");
  // Remove any remaining "efk ..." command fragments to end-of-clause.
  out = out.replace(/\befk\s[^;,.!\n)]*/gi, "");
  // Never allow confirm material through.
  if (confirm) out = out.replace(new RegExp(escapeRegExp(confirm), "g"), "");
  out = out.replace(/--confirm\s+\S+/g, "");
  // Cleanup spacing / punctuation after removals.
  out = out.replace(/\(\s*\)/g, "");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/\s+([,;:.!?\)])/g, "$1");
  return out;
}

export function buildPendingNotification(item: PendingItem): { title: string; body: string } {
  const title = `EFK: ${item.kind} waiting`;
  const safeSummary = sanitizeSummaryForNotification(item.summary, item.confirm);
  const body = `${item.kind} ${item.id}: ${safeSummary || "update waiting"}. Open your AI session and say: show pending`;
  return { title, body };
}

export function buildMoreWaitingNotification(count: number): { title: string; body: string } {
  const title = `EFK: items waiting`;
  const body = `${count} more waiting. Open your AI session and say: show pending`;
  return { title, body };
}

export function buildDigestNotification(count: number): { title: string; body: string } {
  const title = `EFK: daily digest`;
  const body = `${count} items waiting. Open your AI session and say: show pending`;
  return { title, body };
}

export async function runNotify(
  ctx: Ctx,
  opts?: {
    test?: boolean;
    notifyOpts?: NotifyOptions;
  },
): Promise<NotifyResult> {
  const cfg = loadConfig(ctx);
  const notifyCfg: NotifyConfig = cfg.notify ?? { enabled: true, digest: "off" };

  if (opts?.test) {
    // --test sends one "EFK notifications work" notification.
    const sentOk = notify(
      ctx,
      "EFK notifications work",
      "Open your AI session and say: show pending",
      opts.notifyOpts,
    );
    return {
      ok: sentOk,
      test: true,
      sent: sentOk ? 1 : 0,
      new_items: 0,
    };
  }

  if (!notifyCfg.enabled) {
    return { ok: true, sent: 0, new_items: 0 };
  }

  const now = ctx.now();
  if (isQuietHours(now, notifyCfg.quiet_hours)) {
    return { ok: true, quiet_hours_active: true, sent: 0, new_items: 0 };
  }

  const state = readNotifyState(ctx);
  const seenSet = new Set(state.seen);
  const pendingResult = pending(ctx);
  const items = pendingResult.items;

  // Handle daily digest if configured. In digest mode we send only one summary.
  if (notifyCfg.digest === "daily") {
    if (items.length === 0) {
      return { ok: true, sent: 0, new_items: 0 };
    }
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const digestAt = notifyCfg.digest_at ?? "09:00";
    if (isDigestTime(now, digestAt) && state.last_digest_date !== todayStr) {
      const digestNote = buildDigestNotification(items.length);
      const sentOk = notify(ctx, digestNote.title, digestNote.body, opts?.notifyOpts);
      state.last_digest_date = todayStr;
      writeNotifyState(ctx, state);
      return { ok: true, sent: sentOk ? 1 : 0, new_items: items.length };
    }
    return { ok: true, sent: 0, new_items: items.length };
  }

  // Filter items to only new or changed items
  const newItems = items.filter((item) => !seenSet.has(itemNotifyKey(item)));
  if (newItems.length === 0) {
    return { ok: true, sent: 0, new_items: 0 };
  }

  let sentCount = 0;
  const itemsToNotify = newItems.slice(0, 3);
  for (const item of itemsToNotify) {
    const note = buildPendingNotification(item);
    const ok = notify(ctx, note.title, note.body, opts?.notifyOpts);
    if (ok) sentCount += 1;
    seenSet.add(itemNotifyKey(item));
  }

  const remainingCount = newItems.length - itemsToNotify.length;
  if (remainingCount > 0) {
    const moreNote = buildMoreWaitingNotification(remainingCount);
    const ok = notify(ctx, moreNote.title, moreNote.body, opts?.notifyOpts);
    if (ok) sentCount += 1;
    // Mark remaining new items as seen as well so they aren't repeatedly notified
    for (const item of newItems.slice(3)) {
      seenSet.add(itemNotifyKey(item));
    }
  }

  state.seen = Array.from(seenSet);
  writeNotifyState(ctx, state);

  return {
    ok: true,
    sent: sentCount,
    new_items: newItems.length,
  };
}
