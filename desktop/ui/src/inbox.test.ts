process.env.TZ = "America/Los_Angeles";
import { expect, test } from "bun:test";
import { FULL, EMPTY } from "./screens/overview.fixtures";
import { KIND_META, decisionKind, decisions, needsYouCount } from "./inbox";

test("decisions keep payload order and map to kind badges (AC-7)", () => {
  const d = decisions(FULL);
  expect(d.map((i) => i.id)).toEqual(FULL.off_path.find((b) => b.id === "needs_you")!.items.map((i) => i.id));
  expect(d.map((i) => KIND_META[decisionKind(i)!].label)).toEqual(["Blocked", "Approve plan", "Effect", "Ready to release"]);
  expect(needsYouCount(FULL)).toBe(4);
  expect(decisions(EMPTY)).toEqual([]);
});
test("every kind has a badge label (AC-7)", () => {
  const k = (kind: string) => KIND_META[decisionKind({ id: "x", kind, title: "x", status: "x", since: null })!].label;
  expect(["task", "plan", "plan-blocked", "effect", "config", "killswitch", "improve", "release"].map(k)).toEqual(["Blocked", "Approve plan", "Plan blocked", "Effect", "Config", "Killswitch", "Improve", "Ready to release"]);
  expect(KIND_META.release.tone).toBe("ok");
});
test("unknown kinds are dropped", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "needs_you")!.items.push({ id: "z", kind: "mystery", title: "z", status: "x", since: null });
  expect(decisions(ov).some((i) => i.id === "z")).toBe(false);
});

import { keepDecision, nextDecision, isTypingTarget } from "./inbox";
const items = decisions(FULL); // ids: self.t101, plan:billing, eff-9, release:self.t105
test("selection survives refetch, else first (AC-8)", () => {
  expect(keepDecision(items, "plan:billing")).toBe("plan:billing");
  expect(keepDecision(items, "gone")).toBe("self.t101");
  expect(keepDecision(items, null)).toBe("self.t101");
  expect(keepDecision([], "x")).toBe(null);
});
test("j/k clamp (AC-16)", () => {
  expect(nextDecision(items, "self.t101", "j")).toBe("plan:billing");
  expect(nextDecision(items, "release:self.t105", "j")).toBe("release:self.t105");
  expect(nextDecision(items, "self.t101", "k")).toBe("self.t101");
  expect(nextDecision(items, "plan:billing", "x")).toBe("plan:billing");
  expect(nextDecision([], null, "j")).toBe(null);
});
test("typing targets", () => {
  expect(isTypingTarget({ tagName: "TEXTAREA" })).toBe(true);
  expect(isTypingTarget({ tagName: "INPUT" })).toBe(true);
  expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
  expect(isTypingTarget({ tagName: "BUTTON" })).toBe(false);
  expect(isTypingTarget(null)).toBe(false);
});

import { stageHint } from "./inbox";
test("stage hints only when the payload supports them (AC-6)", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "retrying")!.count = 1;
  expect(stageHint(ov, "verifying")).toEqual({ text: "1 retrying", warn: true });
  ov.off_path.find((b) => b.id === "retrying")!.count = 0;
  expect(stageHint(ov, "verifying")).toBe(null);
  ov.metrics.oldest_queued_s = 1320;
  expect(stageHint(ov, "queued")!.text).toBe("oldest 22 min ago");
  ov.metrics.oldest_queued_s = null;
  expect(stageHint(ov, "queued")).toBe(null);
  expect(stageHint(ov, "passed")).toEqual({ text: "awaiting you", warn: false });
  expect(stageHint(EMPTY, "passed")).toBe(null);
  expect(stageHint(ov, "building")).toBe(null);
});

import { ALL_CLEAR_DISMISSED_KEY, allClearOnPayload, clearAllClearDismissed, readAllClearDismissed, writeAllClearDismissed, filterActivity, firstRun, groupByDay, isUnseen, readLastVisit, writeLastVisit } from "./inbox";
import { CLEAR } from "./screens/overview.fixtures";
test("filters by status (AC-13)", () => {
  expect(filterActivity(FULL.recent, "All").length).toBe(FULL.recent.length);
  expect(filterActivity(FULL.recent, "Released").every((r) => r.status === "released")).toBe(true);
  expect(filterActivity(FULL.recent, "Failed").map((r) => r.status).sort()).toEqual(["blocked_human", "verified_fail"]);
  expect(filterActivity(FULL.recent, "In progress").map((r) => r.status)).toEqual(["verified_pass", "submitted", "claimed", "queued"]);
});
test("groups by local day (AC-12)", () => {
  const now = new Date("2026-11-18T18:00:00Z"); // 10:00 PST
  const rows = [
    { ...FULL.recent[0], at: "2026-11-18T17:00:00Z" },
    { ...FULL.recent[1], at: "2026-11-18T07:30:00Z" }, // 23:30 PST 17 Nov → Yesterday
    { ...FULL.recent[2], at: "2026-11-16T20:00:00Z" },
  ];
  expect(groupByDay(rows, now).map((g) => g.label)).toEqual(["Today", "Yesterday", "Mon 16 Nov"]);
});
test("unseen + last visit store (AC-14)", () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  expect(readLastVisit("f", store)).toBe(null);
  writeLastVisit("f", "2026-11-17T23:30:00Z", store);
  const lv = readLastVisit("f", store);
  expect(isUnseen({ ...FULL.recent[0], at: "2026-11-17T23:47:00Z" }, lv)).toBe(true);
  expect(isUnseen({ ...FULL.recent[0], at: "2026-11-17T23:00:00Z" }, lv)).toBe(false);
  expect(isUnseen(FULL.recent[0], null)).toBe(false);
  const boom = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } };
  expect(readLastVisit("f", boom)).toBe(null);
  expect(() => writeLastVisit("f", "x", boom)).not.toThrow();
});
test("first run = all stages zero and no activity (R1)", () => {
  expect(firstRun(EMPTY)).toBe(true);
  expect(firstRun(CLEAR)).toBe(false);
  expect(firstRun(FULL)).toBe(false);
});

import { FEED_FILTERS, filterFeed } from "./inbox";
test("feed chips return exact refs (AC-2, R2-4)", () => {
  const refs = (f: (typeof FEED_FILTERS)[number]) => filterFeed(FULL.activity!, f).map((a) => a.ref);
  expect(FEED_FILTERS).toEqual(["All", "Tasks", "Releases", "Plans", "Effects", "Improve", "Factory"]);
  expect(refs("All")).toEqual(["eff-8", "self.t102", "self", "eff-9", "self.t101", "cand-1", "config", "eff-7", "self.t105", "killswitch"]);
  expect(refs("Tasks")).toEqual(["self.t102", "self.t101", "self.t105"]);
  expect(refs("Releases")).toEqual(["eff-8"]);
  expect(refs("Plans")).toEqual(["self"]);
  expect(refs("Effects")).toEqual(["eff-8", "eff-9", "eff-7"]);
  expect(refs("Improve")).toEqual(["cand-1"]);
  expect(refs("Factory")).toEqual(["config", "killswitch"]);
  for (const f of FEED_FILTERS.filter((x) => x !== "All" && x !== "Improve")) expect(refs(f)).not.toContain("cand-1");
});

import { activityRow } from "./inbox";
test("activity row labels (AC-4)", () => {
  const a = (type: string, detail = "", kind: "task" | "plan" | "effect" | "improve" | "factory" = "task") => activityRow({ at: "2026-11-17T23:00:00Z", kind, type, title: "t", ref: "r", detail });
  expect(a("effect_executed", "git.merge_pr", "effect")).toEqual({ status: "ok", label: "Released", caption: "r · git.merge_pr" });
  expect(a("effect_executed", "fs.write", "effect").label).toBe("Effect executed");
  expect(a("verified_pass")).toEqual({ status: "ok", label: "Passed", caption: "r" });
  expect(a("blocked_human").status).toBe("human");
  expect(a("plan_reviewed", "FAIL", "plan").status).toBe("warn");
  expect(a("plan_reviewed", "PASS", "plan").status).toBe("ok");
  expect(a("candidate_promoted", "", "improve")).toEqual({ status: "pending", label: "Improvement promoted", caption: "r" });
  expect(a("killswitch_engaged", "", "factory")).toMatchObject({ status: "bad", label: "Killswitch on" });
  expect(a("brand_new_type")).toMatchObject({ status: "pending", label: "Brand new type" });
  for (const r of FULL.activity!) expect(activityRow(r).label.length).toBeGreaterThan(0);
});

import { evidenceLines } from "./inbox";
import type { OverviewEvidence } from "./overview";
test("evidence lines (AC-5, AC-6, AC-7)", () => {
  const now = new Date("2026-11-17T23:51:26Z");
  const ev = (o: Partial<OverviewEvidence>): OverviewEvidence => ({ gates_passed: true, merges_clean: true, overlaps: [], base: "main", head_sha: "abc", checked_at: "2026-11-17T23:49:00Z", ...o });
  const t = (o: Partial<OverviewEvidence>) => evidenceLines(ev(o), now).map((l) => l.text);
  expect(evidenceLines(ev({}), now)).toEqual([
    { status: "ok", text: "Gates passed" },
    { status: "ok", text: "Merges cleanly into main · checked 2 min ago" },
    { status: "ok", text: "No file overlap with other passed tasks" },
  ]);
  expect(evidenceLines(ev({ merges_clean: false }), now)[1]).toEqual({ status: "bad", text: "Conflicts with main · checked 2 min ago" });
  const nul = evidenceLines(ev({ merges_clean: null, base: null, checked_at: null }), now);
  expect(nul[1]).toEqual({ status: "pending", text: "Merge not checked" });
  for (const l of nul) expect(l.text).not.toMatch(/clean/i);
  expect(t({ base: null })[1]).toBe("Merges cleanly into base branch · checked 2 min ago");
  expect(t({ checked_at: null })[1]).toBe("Merges cleanly into main");
  expect(evidenceLines(ev({ overlaps: ["a", "b"] }), now)[2]).toEqual({ status: "warn", text: "Overlaps with a, b" });
  expect(t({ overlaps: ["a", "b", "c", "d", "e"] })[2]).toBe("Overlaps with a, b, c +2 more");
  expect(evidenceLines(ev({ gates_passed: false }), now)[0]).toEqual({ status: "bad", text: "Gates did not pass" });
});

import { isAutonomous, planOf, releaseTask, releaseView } from "./inbox";
import { LEGACY } from "./screens/overview.fixtures";
test("release join (AC-8, AC-9)", () => {
  const now = new Date("2026-11-17T23:51:26Z");
  expect(releaseTask(FULL, "self.t102")?.id).toBe("self.t102");
  expect(releaseTask(FULL, "self.t999")).toBe(null);
  expect(releaseTask(FULL, null)).toBe(null);
  expect(releaseTask(FULL, "self.t104")).toBe(null); // released stage, not passed
  const ov = structuredClone(FULL);
  ov.stages.find((s) => s.id === "passed")!.items[0].evidence = null;
  expect(releaseTask(ov, "self.t102")).toBe(null);
  expect(releaseTask(LEGACY, "self.t102")).toBe(null);
  expect(planOf(FULL, "self.t102")).toBe("self");
  expect(planOf(FULL, "nope")).toBe(null);
  expect(isAutonomous(FULL, "self")).toBe(true);
  expect(isAutonomous(FULL, "site")).toBe(false);
  expect(isAutonomous(FULL, null)).toBe(false);
  expect(isAutonomous(LEGACY, "self")).toBe(false);
  expect(releaseView(FULL, "self.t102", now)).toMatchObject({ item: { id: "self.t102" }, auto: true, now });
  expect(releaseView(FULL, "self.t105", now)?.auto).toBe(false); // not in recent
  expect(releaseView(FULL, undefined, now)).toBe(null);
  expect(releaseView(LEGACY, "self.t102", now)).toBe(null);
});

import { autonomyLabel, daemonState } from "./inbox";
test("autonomy label and daemon state (AC-10, AC-11, AC-12)", () => {
  expect(autonomyLabel(undefined)).toBe(null);
  expect(autonomyLabel(LEGACY)).toBe(null);
  expect(autonomyLabel({ ...FULL, autonomy: { plans: [] } })).toBe("Off");
  expect(autonomyLabel(FULL)).toBe("1 plan");
  expect(autonomyLabel({ ...FULL, autonomy: { plans: ["a", "b"] } })).toBe("2 plans");
  const d = (running: boolean | null | undefined, installed = true) => ({ ...FULL, daemon: { installed, label: "x", running } });
  expect(daemonState(undefined, "stopped")).toBe("stopped");
  expect(daemonState(LEGACY, "stopped")).toBe("stopped");
  expect(daemonState(LEGACY, "running")).toBe("running");
  expect(daemonState(LEGACY, "unknown")).toBe("unknown");
  expect(daemonState(d(true), "stopped")).toBe("running");
  expect(daemonState(d(false), "running")).toBe("stopped");
  expect(daemonState(d(null), "stopped")).toBe("unknown");
  expect(daemonState(d(false, false), "running")).toBe("not_installed");
});

// ---- slide-over panel (plan 2026-11-20-slide-over-panel) ----
import { detailsTarget, inboxKey, panelAfterRefetch, planChipFor, planLabel, rowActionsFor, slideBack, slidePush, type SlideEntry } from "./inbox";
const D = (id: string): SlideEntry => ({ type: "decision", id });
test("AC-10: panelAfterRefetch keeps an open decision that is still there, closes one that left", () => {
  expect(panelAfterRefetch(items, [D("plan:billing")])).toEqual([D("plan:billing")]);
  expect(panelAfterRefetch(items, [D("gone")])).toEqual([]);
  expect(panelAfterRefetch(items, [D("gone"), { type: "plan", id: "self" }])).toEqual([]);
  expect(panelAfterRefetch([], [])).toEqual([]);
  const chip: SlideEntry[] = [{ type: "plan", id: "self" }];
  expect(panelAfterRefetch([], chip)).toBe(chip);
});
test("AC-9: inboxKey: j/k move the highlight only, Enter opens it, dialogs/typing are no-ops", () => {
  const s = { items, selected: "self.t101", open: null, typing: false, dialogOpen: false };
  expect(inboxKey(s, "j")).toEqual({ selected: "plan:billing", open: null, preventDefault: true });
  expect(inboxKey({ ...s, selected: "plan:billing" }, "k")).toEqual({ selected: "self.t101", open: null, preventDefault: true });
  expect(inboxKey(s, "Enter")).toEqual({ selected: "self.t101", open: "self.t101", preventDefault: true });
  expect(inboxKey({ ...s, dialogOpen: true }, "j")).toEqual({ selected: "self.t101", open: null, preventDefault: false });
  expect(inboxKey({ ...s, typing: true }, "Enter")).toEqual({ selected: "self.t101", open: null, preventDefault: false });
  expect(inboxKey({ ...s, items: [], selected: null }, "Enter")).toEqual({ selected: null, open: null, preventDefault: false });
  expect(inboxKey(s, "x")).toEqual({ selected: "self.t101", open: null, preventDefault: false });
});
test("AC-8: detailsTarget is null until a decision is open; plan/task entries load nothing via it", () => {
  expect(detailsTarget(items, [])).toBe(null);
  expect(detailsTarget(items, [D("eff-9")])?.id).toBe("eff-9");
  expect(detailsTarget(items, [D("self.t101"), { type: "plan", id: "self" }])).toBe(null);
  expect(detailsTarget(items, [D("gone")])).toBe(null);
});
test("AC-18: slide stack push/back/close", () => {
  const a: SlideEntry[] = [{ type: "task", id: "self.t101" }];
  const b = slidePush(a, { type: "plan", id: "self" });
  expect(b).toEqual([{ type: "task", id: "self.t101" }, { type: "plan", id: "self" }]);
  expect(slidePush(b, { type: "plan", id: "self" })).toBe(b);
  expect(slideBack(b)).toEqual(a);
  expect(slideBack(a)).toEqual([]);
});
test("AC-15: plan chip only for rows with a plan_id; title from plans{} else the id; plan rows get none", () => {
  const ov = { ...FULL, plans: { self: { title: "EFK self-improvement", status: "approved" }, x: { title: "", status: "draft" } } };
  expect(planLabel(ov, "self")).toBe("EFK self-improvement");
  expect(planLabel(ov, "x")).toBe("x");
  expect(planLabel(FULL, "nope")).toBe("nope");
  const row = (kind: string, plan_id?: string) => ({ id: "r", kind, title: "", status: "", since: null, plan_id });
  expect(planChipFor(row("task", "self"))).toBe("self");
  expect(planChipFor(row("effect", "self"))).toBe("self");
  expect(planChipFor(row("task"))).toBe(null);
  expect(planChipFor(row("task", ""))).toBe(null);
  for (const k of ["plan", "plan-blocked", "killswitch", "config", "improve"]) expect(planChipFor(row(k, "self"))).toBe(null);
});
test("rev 2: verb-only quick actions per kind (no object, no …), Details last on every kind", () => {
  const k = (kind: string) => rowActionsFor(kind).map((a) => `${a.label}/${a.act}/${a.variant}`);
  expect(k("task")).toEqual(["Unblock/unblock/secondary", "Cancel/cancel/destructive-outline", "Details/details/ghost"]);
  expect(k("release")).toEqual(["Release/release/secondary", "Details/details/ghost"]);
  expect(k("plan")).toEqual(["Approve/approve/secondary", "Reject/reject/destructive-outline", "Details/details/ghost"]);
  expect(k("plan-blocked")).toEqual(["Revise/revise/secondary", "Reject/reject/destructive-outline", "Details/details/ghost"]);
  expect(k("plan-stuck")).toEqual(["Retry/unblock/secondary", "Details/details/ghost"]);
  expect(k("config")).toEqual(["Apply/approve/secondary", "Details/details/ghost"]);
  expect(k("effect")).toEqual(["Approve/approve/destructive", "Details/details/ghost"]);
  expect(k("killswitch")).toEqual(["Turn off/killswitch/destructive", "Details/details/ghost"]);
  expect(k("improve")).toEqual(["Copy/copy/secondary", "Details/details/ghost"]);
  expect(k("mystery")).toEqual([]);
});
import { activityPlanChip } from "./inbox";
import { releaseTaskIdOf } from "./actions";
test("release rows: chip shows, id helper strips the prefix, a new release item resets the all-clear dismissal", () => {
  expect(planChipFor({ kind: "release", plan_id: "self" })).toBe("self");
  expect(releaseTaskIdOf("release:self.t105")).toBe("self.t105");
  expect(releaseTaskIdOf("self.t105")).toBe("self.t105");
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  writeAllClearDismissed("f", store);
  expect(allClearOnPayload(true, true, "f", store)).toBe(false);
  expect(readAllClearDismissed("f", store)).toBe(false);
});
test("AC-15: activity chip only with plan_id, never on improve/factory", () => {
  const a = (kind: string, plan_id?: string) => ({ kind, plan_id });
  expect(activityPlanChip(a("task", "self"))).toBe("self");
  expect(activityPlanChip(a("plan", "self"))).toBe("self");
  expect(activityPlanChip(a("effect", "self"))).toBe("self");
  expect(activityPlanChip(a("task"))).toBe(null);
  expect(activityPlanChip(a("improve", "self"))).toBe(null);
  expect(activityPlanChip(a("factory", "self"))).toBe(null);
});

function flagStore() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
test("all-clear dismissed: key, read/write/clear, null and throwing storage", () => {
  expect(ALL_CLEAR_DISMISSED_KEY("f")).toBe("efk.desktop.allClearDismissed.f");
  const s = flagStore();
  expect(readAllClearDismissed("f", s)).toBe(false);
  writeAllClearDismissed("f", s);
  expect(s.m.has("efk.desktop.allClearDismissed.f")).toBe(true);
  expect(readAllClearDismissed("f", s)).toBe(true);
  clearAllClearDismissed("f", s);
  expect(readAllClearDismissed("f", s)).toBe(false);
  expect(readAllClearDismissed("f", null)).toBe(false);
  expect(() => { writeAllClearDismissed("f", null); clearAllClearDismissed("f", null); }).not.toThrow();
  const boom = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
  expect(readAllClearDismissed("f", boom)).toBe(false);
  expect(() => { writeAllClearDismissed("f", boom); clearAllClearDismissed("f", boom); }).not.toThrow();
});
test("all-clear dismissal: hydrate, reset on a decision, shows again when clear, per factory", () => {
  const s = flagStore();
  writeAllClearDismissed("a", s);
  // reload: hydrated from storage, still hidden on a clear payload
  const hydrated = readAllClearDismissed("a", s);
  expect(hydrated).toBe(true);
  expect(allClearOnPayload(hydrated, false, "a", s)).toBe(true);
  // another factory is independent
  expect(readAllClearDismissed("b", s)).toBe(false);
  writeAllClearDismissed("b", s);
  // a decision arrives: flag and storage cleared for a only
  expect(allClearOnPayload(true, true, "a", s)).toBe(false);
  expect(readAllClearDismissed("a", s)).toBe(false);
  expect(readAllClearDismissed("b", s)).toBe(true);
  // then it clears: banner shows again
  expect(allClearOnPayload(false, false, "a", s)).toBe(false);
});
