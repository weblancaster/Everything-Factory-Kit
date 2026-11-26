import type { ButtonVariant } from "@/components/ds/Button";
// Pure Inbox model. Every number is read from the overview payload; nothing is recounted (I-1).
import type { BadgeTone } from "@/components/ds/Badge";
import { actionKind, isRevisionTask } from "@/actions";
import type { Status } from "@/components/ds/status";
import type { ShellControls } from "@/components/shell/AppShell";
import type { Overview, OverviewActivity, OverviewEvidence, OverviewItem, StageId } from "@/overview";
import { ago } from "@/time";

export type DecisionKind = "task" | "plan" | "plan-blocked" | "plan-stuck" | "effect" | "config" | "killswitch" | "improve" | "release";

export const KIND_META: Record<DecisionKind, { label: string; tone: BadgeTone }> = {
  task: { label: "Blocked", tone: "bad" },
  plan: { label: "Approve plan", tone: "human" },
  "plan-blocked": { label: "Plan blocked", tone: "warn" },
  "plan-stuck": { label: "Review stuck", tone: "bad" },
  effect: { label: "Effect", tone: "warn" },
  config: { label: "Config", tone: "accent" },
  killswitch: { label: "Killswitch", tone: "bad" },
  improve: { label: "Improve", tone: "accent-2" },
  release: { label: "Ready to release", tone: "ok" },
};

/** Row/pane badge: a failed `plan revise` planner task reads "Revision failed", else the kind's label. */
export const decisionLabel = (it: OverviewItem, k: DecisionKind): string => (k === "task" && isRevisionTask(it.id) ? "Revision failed" : KIND_META[k].label);
/** A plan-blocked row whose revise planner task is live (overview status "revising"). */
export const isRevising = (it: OverviewItem) => it.kind === "plan-blocked" && it.status === "revising";

/** The decision kind of a needs-you item; derived from the existing action kind. */
export const decisionKind = (it: OverviewItem): DecisionKind | null => actionKind(it);

/** needs_you items in payload order, unknown kinds dropped. */
export function decisions(ov: Overview): OverviewItem[] {
  return ov.off_path.find((b) => b.id === "needs_you")?.items.filter((i) => decisionKind(i) !== null) ?? [];
}

export const needsYouCount = (ov: Overview): number => ov.off_path.find((b) => b.id === "needs_you")?.count ?? 0;

/** Keep the selected id across refetches; fall back to the first decision. */
export function keepDecision(items: OverviewItem[], selected: string | null): string | null {
  if (selected && items.some((i) => i.id === selected)) return selected;
  return items[0]?.id ?? null;
}

/** j = +1, k = -1, clamped (no wrap). */
export function nextDecision(items: OverviewItem[], selected: string | null, key: string): string | null {
  const i = items.findIndex((x) => x.id === selected);
  if (key === "j") return items[Math.min(items.length - 1, i + 1)]?.id ?? null;
  if (key === "k") return items[Math.max(0, i - 1)]?.id ?? null;
  return selected;
}

/** `n` focuses the inline New request input: no modifier, not typing, and no dialog is open. */
export const newRequestKey = (key: string, s: { typing: boolean; dialogOpen: boolean; mod: boolean }): boolean =>
  key === "n" && !s.typing && !s.dialogOpen && !s.mod;

export function isTypingTarget(el: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!el) return false;
  return el.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName ?? "");
}

/** Small stage-strip hint, only when the payload carries the number behind it. */
export function stageHint(ov: Overview, id: StageId): { text: string; warn: boolean } | null {
  const count = ov.stages.find((s) => s.id === id)?.count ?? 0;
  if (id === "verifying") {
    const r = ov.off_path.find((b) => b.id === "retrying")?.count ?? 0;
    return r > 0 ? { text: `${r} retrying`, warn: true } : null;
  }
  if (id === "queued" && ov.metrics.oldest_queued_s != null && count > 0) {
    const since = new Date(Date.parse(ov.generated_at) - ov.metrics.oldest_queued_s * 1000).toISOString();
    return { text: `oldest ${ago(since, ov.generated_at)}`, warn: false };
  }
  if (id === "passed" && count > 0) return { text: "awaiting you", warn: false };
  return null;
}

/** New factory: nothing in any stage and no activity yet. */
export const firstRun = (ov: Overview): boolean => ov.stages.every((s) => s.count === 0) && ov.recent.length === 0;

export const ACTIVITY_FILTERS = ["All", "Released", "Failed", "In progress"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];
const FILTER_STATUSES: Record<Exclude<ActivityFilter, "All">, string[]> = {
  Released: ["released"],
  Failed: ["verified_fail", "blocked", "blocked_human"],
  "In progress": ["queued", "claimed", "submitted", "verified_pass"],
};
export function filterActivity<T extends { status: string }>(rows: T[], f: ActivityFilter): T[] {
  return f === "All" ? rows : rows.filter((r) => FILTER_STATUSES[f].includes(r.status));
}

/** Local-day groups in payload order. Labels: Today, Yesterday, else e.g. "Mon 16 Nov". */
export function groupByDay<T extends { at: string }>(rows: T[], now: Date): { label: string; rows: T[] }[] {
  const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = key(now);
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  const yesterday = key(y);
  const out: { label: string; rows: T[] }[] = [];
  for (const r of rows) {
    const d = new Date(r.at);
    const k = key(d);
    const label = k === today ? "Today" : k === yesterday ? "Yesterday" : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
    const last = out[out.length - 1];
    if (last && last.label === label) last.rows.push(r);
    else out.push({ label, rows: [r] });
  }
  return out;
}

export const LAST_VISIT_KEY = (factory: string) => `efk.desktop.lastVisit.${factory}`;
type Store = Pick<Storage, "getItem" | "setItem">;
export function readLastVisit(factory: string, store: Store | null): string | null {
  try { return store?.getItem(LAST_VISIT_KEY(factory)) ?? null; } catch { return null; }
}
export function writeLastVisit(factory: string, at: string, store: Store | null): void {
  try { store?.setItem(LAST_VISIT_KEY(factory), at); } catch { /* private mode: unseen dots just won't persist */ }
}

export const ALL_CLEAR_DISMISSED_KEY = (factory: string) => `efk.desktop.allClearDismissed.${factory}`;
type FlagStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export function readAllClearDismissed(factory: string, store: FlagStore | null): boolean {
  try { return store?.getItem(ALL_CLEAR_DISMISSED_KEY(factory)) === "1"; } catch { return false; }
}
export function writeAllClearDismissed(factory: string, store: FlagStore | null): void {
  try { store?.setItem(ALL_CLEAR_DISMISSED_KEY(factory), "1"); } catch { /* private mode: the banner just returns on reload */ }
}
export function clearAllClearDismissed(factory: string, store: FlagStore | null): void {
  try { store?.removeItem(ALL_CLEAR_DISMISSED_KEY(factory)); } catch { /* private mode: nothing persisted to clear */ }
}
/** Pure transition on a new payload: any decision resets the dismissal (and its stored flag) so the next clear shows the banner. */
export function allClearOnPayload(dismissed: boolean, hasDecisions: boolean, factory: string, store: FlagStore | null): boolean {
  if (!hasDecisions) return dismissed;
  if (dismissed || readAllClearDismissed(factory, store)) clearAllClearDismissed(factory, store);
  return false;
}
export const isUnseen = (r: { at: string }, lastVisit: string | null): boolean => lastVisit !== null && Date.parse(r.at) > Date.parse(lastVisit);

export const FEED_FILTERS = ["All", "Tasks", "Releases", "Plans", "Effects", "Improve", "Factory"] as const;
export type FeedFilter = (typeof FEED_FILTERS)[number];
/** A release is a successful merge effect (there is no `released` event type). */
export const isRelease = (a: OverviewActivity): boolean => a.kind === "effect" && a.type === "effect_executed" && a.detail === "git.merge_pr";
const FEED_KIND = { Tasks: "task", Plans: "plan", Effects: "effect", Improve: "improve", Factory: "factory" } as const;
export function filterFeed(rows: OverviewActivity[], f: FeedFilter): OverviewActivity[] {
  if (f === "All") return rows;
  if (f === "Releases") return rows.filter(isRelease);
  return rows.filter((r) => r.kind === FEED_KIND[f]);
}

const TYPE_LABEL: Record<string, [string, Status]> = {
  task_queued: ["Queued", "pending"], task_cancelled: ["Cancelled", "pending"], submitted: ["Verifying", "running"],
  verified_pass: ["Passed", "ok"], verified_fail: ["Retrying", "warn"], blocked: ["Blocked", "bad"], blocked_human: ["Needs you", "human"],
  unblocked: ["Unblocked", "ok"], claim_expired: ["Claim expired", "warn"],
  plan_added: ["Plan added", "pending"], plan_revised: ["Plan revised", "pending"], plan_reviewed: ["Plan reviewed", "ok"],
  plan_approved: ["Plan approved", "ok"], plan_rejected: ["Plan rejected", "bad"], plan_autonomy_revoked: ["Autonomy revoked", "warn"],
  effect_proposed: ["Effect proposed", "human"], effect_approved: ["Effect approved", "ok"], effect_executed: ["Effect executed", "ok"],
  effect_denied: ["Effect denied", "bad"], effect_failed: ["Effect failed", "bad"],
  candidate_proposed: ["Improvement proposed", "pending"], candidate_promoted: ["Improvement promoted", "pending"],
  candidate_rejected: ["Improvement rejected", "pending"], candidate_reverted: ["Improvement reverted", "pending"],
  kit_suggested: ["Kit suggested", "pending"], killswitch_engaged: ["Killswitch on", "bad"], killswitch_released: ["Killswitch off", "ok"],
  config_applied: ["Config applied", "ok"], config_reloaded: ["Config reloaded", "ok"], config_reload_failed: ["Config reload failed", "bad"],
};
const humanise = (t: string) => { const s = t.replace(/_/g, " ").trim().toLowerCase(); return s ? s[0].toUpperCase() + s.slice(1) : t; };

/** Icon status, type label and caption for one feed row; unknown types are humanised. */
export function activityRow(a: OverviewActivity): { status: Status; label: string; caption: string } {
  let [label, status]: [string, Status] = TYPE_LABEL[a.type] ?? [humanise(a.type), "pending"];
  if (isRelease(a)) label = "Released";
  if (a.type === "plan_reviewed" && a.detail === "FAIL") status = "warn";
  return { status, label, caption: a.detail ? `${a.ref} · ${a.detail}` : a.ref };
}

export type EvidenceLine = { status: Status; text: string };
/** Release checklist copy; `merges_clean: null` is "not checked", never clean. */
export function evidenceLines(ev: OverviewEvidence, now: Date): EvidenceLine[] {
  const out: EvidenceLine[] = [ev.gates_passed ? { status: "ok", text: "Gates passed" } : { status: "bad", text: "Gates did not pass" }];
  const base = ev.base ?? "base branch";
  const checked = ev.checked_at ? ` · checked ${ago(ev.checked_at, now.toISOString())}` : "";
  if (ev.merges_clean === null) out.push({ status: "pending", text: "Merge not checked" });
  else if (ev.merges_clean) out.push({ status: "ok", text: `Merges cleanly into ${base}${checked}` });
  else out.push({ status: "bad", text: `Conflicts with ${base}${checked}` });
  if (ev.overlaps.length === 0) out.push({ status: "ok", text: "No file overlap with other passed tasks" });
  else {
    const more = ev.overlaps.length > 3 ? ` +${ev.overlaps.length - 3} more` : "";
    out.push({ status: "warn", text: `Overlaps with ${ev.overlaps.slice(0, 3).join(", ")}${more}` });
  }
  return out;
}

/** Passed-stage item for a release effect, via the pending row's task_id. null when unknown or no evidence. */
export function releaseTask(ov: Overview, taskId: string | null | undefined): OverviewItem | null {
  if (!taskId) return null;
  const it = ov.stages.find((s) => s.id === "passed")?.items.find((i) => i.id === taskId);
  return it?.evidence ? it : null;
}
export const planOf = (ov: Overview, taskId: string): string | null => ov.recent.find((r) => r.id === taskId)?.plan_id || null;
export const isAutonomous = (ov: Overview, planId: string | null): boolean => !!planId && (ov.autonomy?.plans.includes(planId) ?? false);
export type ReleaseView = { item: OverviewItem; auto: boolean; now: Date };
/** The one function InboxAside calls: releaseTask + planOf + isAutonomous. */
export function releaseView(ov: Overview, taskId: string | null | undefined, now: Date): ReleaseView | null {
  const item = releaseTask(ov, taskId);
  return item ? { item, auto: isAutonomous(ov, planOf(ov, item.id)), now } : null;
}

/** Sidebar autonomy badge text; null hides the row (older binary). */
export const autonomyLabel = (ov?: Overview): string | null =>
  !ov?.autonomy ? null : ov.autonomy.plans.length === 0 ? "Off" : `${ov.autonomy.plans.length} ${ov.autonomy.plans.length === 1 ? "plan" : "plans"}`;
/** Payload wins when it has `running`; absent field → fall back to controls (older efk). */
export function daemonState(ov: Overview | undefined, fallback: ShellControls["daemon"]): ShellControls["daemon"] {
  const d = ov?.daemon;
  if (!d || d.running === undefined) return fallback;
  if (!d.installed) return "not_installed";
  return d.running === null ? "unknown" : d.running ? "running" : "stopped";
}

// ---- slide-over panel: highlight vs open, the panel stack, plan chips, inline row actions ----

/** One slide-over page: a Needs-you decision, a task's full detail, or a plan's full detail. */
export type SlideEntry = { type: "decision" | "task" | "plan"; id: string };

/** Open a page on top; opening the page already on top is a no-op. */
export function slidePush(stack: SlideEntry[], e: SlideEntry): SlideEntry[] {
  const top = stack[stack.length - 1];
  return top && top.type === e.type && top.id === e.id ? stack : [...stack, e];
}
/** "Back to task": drop the top page; an empty stack means the panel is closed. */
export const slideBack = (stack: SlideEntry[]): SlideEntry[] => stack.slice(0, -1);

/** After a refetch: a panel opened on a decision closes when that decision is gone; others stay. */
export function panelAfterRefetch(items: OverviewItem[], stack: SlideEntry[]): SlideEntry[] {
  const root = stack[0];
  if (root?.type === "decision" && !items.some((i) => i.id === root.id)) return [];
  return stack;
}

/** The decision whose evidence (binding / task show / pending) should load: the open one, never the highlight. */
export function detailsTarget(items: OverviewItem[], stack: SlideEntry[]): OverviewItem | null {
  const top = stack[stack.length - 1];
  return top?.type === "decision" ? items.find((i) => i.id === top.id) ?? null : null;
}

/** Inbox keys: j/k move the highlight, Enter opens it; nothing while typing or a dialog is open. */
export function inboxKey(
  s: { items: OverviewItem[]; selected: string | null; open: string | null; typing: boolean; dialogOpen: boolean },
  key: string,
): { selected: string | null; open: string | null; preventDefault: boolean } {
  const none = { selected: s.selected, open: s.open, preventDefault: false };
  if (s.typing || s.dialogOpen) return none;
  if (key === "j" || key === "k") {
    const id = nextDecision(s.items, s.selected, key);
    return id === null ? none : { selected: id, open: s.open, preventDefault: true };
  }
  if (key === "Enter" && s.selected && s.items.some((i) => i.id === s.selected)) return { selected: s.selected, open: s.selected, preventDefault: true };
  return none;
}

const NO_CHIP = new Set(["plan", "plan-blocked", "plan-stuck", "killswitch", "config", "improve"]);
/** The plan a row's chip opens: its `plan_id` (efk ≥ G1). Plan rows are the plan; factory-wide kinds have none. */
export const planChipFor = (row: { kind: string; plan_id?: string }): string | null => (!row.plan_id || NO_CHIP.has(row.kind) ? null : row.plan_id);
/** Chip text: the plan's `# Title` from `overview.plans`, else its id. */
export const planLabel = (ov: Pick<Overview, "plans">, id: string): string => ov.plans?.[id]?.title || id;

export type RowAction = { act: "unblock" | "cancel" | "killswitch" | "release" | "approve" | "reject" | "revise" | "copy" | "details"; label: string; variant: ButtonVariant };
const DETAILS: RowAction = { act: "details", label: "Details", variant: "ghost" };
/** Row buttons: verb-only labels (the row names the object; screen readers get it from an sr-only suffix). Quick actions run inline or open a centered confirm / approval modal; Details opens the page. */
export function rowActionsFor(kind: string): RowAction[] {
  switch (kind) {
    case "task": return [{ act: "unblock", label: "Unblock", variant: "secondary" }, { act: "cancel", label: "Cancel", variant: "destructive-outline" }, DETAILS];
    case "release": return [{ act: "release", label: "Release", variant: "secondary" }, DETAILS];
    case "plan": return [{ act: "approve", label: "Approve", variant: "secondary" }, { act: "reject", label: "Reject", variant: "destructive-outline" }, DETAILS];
    case "plan-blocked": return [{ act: "revise", label: "Revise", variant: "secondary" }, { act: "reject", label: "Reject", variant: "destructive-outline" }, DETAILS];
    case "plan-stuck": return [{ act: "unblock", label: "Retry", variant: "secondary" }, DETAILS];
    case "config": return [{ act: "approve", label: "Apply", variant: "secondary" }, DETAILS];
    case "effect": return [{ act: "approve", label: "Approve", variant: "destructive" }, DETAILS];
    case "killswitch": return [{ act: "killswitch", label: "Turn off", variant: "destructive" }, DETAILS];
    case "improve": return [{ act: "copy", label: "Copy", variant: "secondary" }, DETAILS];
    default: return [];
  }
}

/** Activity chip: the event's plan_id (efk ≥ G1), except improve candidates and factory events. */
export const activityPlanChip = (a: { kind: string; plan_id?: string }): string | null => (!a.plan_id || a.kind === "improve" || a.kind === "factory" ? null : a.plan_id);
