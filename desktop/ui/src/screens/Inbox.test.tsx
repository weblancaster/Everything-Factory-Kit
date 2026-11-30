process.env.TZ = "America/Los_Angeles";
import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { InboxView } from "./Inbox";
import { CLEAR, EMPTY, FULL, LEGACY, LONG_UNICODE } from "./overview.fixtures";

const now = new Date("2026-11-17T23:55:00Z");
const p = { factoryId: "efk", factoryName: "F", controls: { daemon: "running" as const, killswitch: false }, selected: null, onSelect: () => {}, lastVisit: null, now };
const count = (out: string, id: string) => out.match(new RegExp(`data-stage="${id}"[\\s\\S]*?data-count[^>]*>([^<]*)<`))?.[1];

test("pipeline strip counts equal payload, linked to the board (AC-5)", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  for (const s of FULL.stages) expect(count(out, s.id)).toBe(String(s.count));
  expect([...out.matchAll(/data-stage="([a-z]+)"/g)].map((m) => m[1])).toEqual(FULL.stages.map((s) => s.id));
  expect(out).toContain('href="#f/efk/board?stage=queued"');
  expect(out).toContain("1 retrying");
  expect(out).toContain("awaiting you");
});
test("header: factory name and updated time", () => {
  expect(html(<InboxView {...p} data={FULL} />)).toContain("F · updated 3 min ago");
});
test("needs you lists decisions in order with kind badges; no all-clear (AC-7)", () => {
  const out = html(<InboxView {...p} data={FULL} selected="plan:billing" />);
  expect(out).toContain('aria-label="Needs you"');
  expect(out).toMatch(/aria-current="true"[\s\S]*?Approve plan billing/);
  expect(out.match(/aria-current="true"/g)?.length).toBe(1);
  const needs = out.match(/aria-label="Needs you"[\s\S]*?<\/section>/)![0];
  expect([...needs.matchAll(/id="decision-([^"]+)"/g)].map((m) => m[1])).toEqual(["self.t101", "plan:billing", "eff-9", "release:self.t105"]);
  expect(needs).toMatch(/Blocked[\s\S]*Approve plan[\s\S]*Effect[\s\S]*Ready to release/);
  expect(out).not.toContain("all caught up");
});
test("needs you shows the payload count when items are capped (I-1)", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "needs_you")!.count = 40;
  const out = html(<InboxView {...p} data={ov} />);
  expect(out).toContain("Showing 4 of 40");
  expect(out).toMatch(/data-tone="human"[^>]*>(<[^>]*>)*40</);
});
test("all clear when nothing waits (AC-9)", () => {
  const out = html(<InboxView {...p} data={CLEAR} />);
  expect(out).toContain("You&#x27;re all caught up");
  expect(out).not.toContain('aria-label="Needs you"');
  expect(out).toContain('aria-label="Latest activity"');
});
test("first run: empty activity, no all-clear (AC-10)", () => {
  const out = html(<InboxView {...p} data={EMPTY} />);
  expect(out).toContain("No activity yet");
  expect(out).not.toContain("all caught up");
});
test("banners (AC-11)", () => {
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "running", killswitch: true }} />)).toMatch(/Killswitch is on[\s\S]*Turn off/);
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "stopped", killswitch: false }} />)).toMatch(/Daemon is not running[\s\S]*Start daemon/);
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "not_installed", killswitch: false }} />)).toMatch(/Daemon is not installed[\s\S]*Install daemon/);
  const both = html(<InboxView {...p} data={FULL} controls={{ daemon: "stopped", killswitch: true }} />);
  expect(both.indexOf("Killswitch is on")).toBeLessThan(both.indexOf("Daemon is not running"));
  expect(html(<InboxView {...p} data={FULL} />)).not.toContain("Killswitch is on");
  expect(html(<InboxView {...p} data={FULL} />)).not.toContain("Daemon is not");
});
test("unseen rows are labelled New (AC-14)", () => {
  const feed = html(<InboxView {...p} data={FULL} lastVisit="2026-11-17T23:35:00Z" />);
  const fn = FULL.activity!.filter((r) => r.at > "2026-11-17T23:35:00Z").length;
  expect(feed.match(/>New</g)?.length).toBe(fn);
  expect(feed).toContain(`${fn} new since your last visit`);
  const out = html(<InboxView {...p} data={LEGACY} lastVisit="2026-11-17T23:35:00Z" />);
  const n = FULL.recent.filter((r) => r.at > "2026-11-17T23:35:00Z").length;
  expect(out.match(/>New</g)?.length).toBe(n);
  expect(out).toContain(`${n} new since your last visit`);
});
test("activity: day groups, filter tabs, status text", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  // every FULL.recent row is 17 Nov PST and now is 15:55 PST 17 Nov
  expect(out).toContain(">Today<");
  expect(out).not.toContain(">Yesterday<");
  expect(out).toMatch(/role="tab" aria-selected="true"[^>]*>All</);
  expect(out).toContain(">Released<");
});
test("loading and error", () => {
  expect(html(<InboxView {...p} loading />)).toContain('aria-busy="true"');
  const err = html(<InboxView {...p} error={{ code: "NOT_A_FACTORY", message: "x", remediation: "Run efk init." }} onRetry={() => {}} />);
  expect(err).toContain("Couldn&#x27;t read the factory. NOT_A_FACTORY");
  expect(err).toContain("Retry");
});

import { DecisionPageView, decisionRelease, type DecisionActions, type DecisionDetails } from "./DecisionPane";
import type { Binding } from "@/actions";
import { staticTaskLive, taskLiveOf } from "./task/useTaskLive";

const it = (kind: string, id = `${kind}:x`) => ({ id, kind, title: `T ${kind}`, status: "s", since: null });
const acts: DecisionActions = { busy: false };
const planB = (verdict?: string): Binding => ({ status: "ready", token: "t", details: { kind: "plan", show: { title: "Plan x", plan: { id: "x", tasks: [{ id: "x.t1", role: "dev" }] }, review: verdict ? { verdict, blocker_count: 0 } : undefined } } });
const pane = (kind: string, details: DecisionDetails) => html(<DecisionPageView item={it(kind)} details={details} actions={acts} top={null} />);
const primary = (out: string) => out.match(/<button[^>]*data-primary-action[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";

test("plan: PASS enables Approve, BLOCK disables it, body is PlanDetails (AC-15, I-5)", () => {
  const ok = pane("plan", { kind: "plan", binding: planB("PASS") });
  expect(ok).toContain(">Approve plan<");
  expect(ok).toContain("Plan x");
  expect(ok).toContain("x.t1");
  expect(primary(ok)).toContain("Approve");
  expect(primary(ok)).not.toContain('disabled=""');
  expect(ok).toContain(">Reject<");
  expect(primary(pane("plan", { kind: "plan", binding: planB("BLOCK") }))).toContain('disabled=""');
  expect(primary(pane("plan", { kind: "plan", binding: planB() }))).toContain('disabled=""');
});
test("binding states: loading, changed, error", () => {
  expect(pane("plan", { kind: "plan", binding: { status: "loading" } })).toContain("Loading details");
  const ch = pane("config", { kind: "config", binding: { status: "changed" } });
  expect(ch).toContain("changed while you were reading it");
  expect(primary(ch)).toContain('disabled=""');
  expect(pane("plan", { kind: "plan", binding: { status: "error", error: { code: "ACTION_GONE", message: "gone" } } })).toContain("ACTION_GONE");
});
test("task: last error, attempt, Unblock + Cancel (AC-15)", () => {
  const out = pane("task", { kind: "task", live: staticTaskLive({ id: "t", status: "blocked_human", attempt: 3, last_error: "boom", runs: [{ run_id: "r1", started_at: "2026-11-17T20:00:00Z", outcome: "fail" }] }) });
  expect(out).toContain(">Blocked<");
  expect(out).toContain("attempt 3");
  expect(out).toContain("Last error · boom");
  expect(out).toContain("Run r1 · started 2026-11-17 20:00:00 UTC");
  expect(primary(out)).toContain("Unblock");
  expect(out).toContain(">Cancel<");
  expect(pane("task", { kind: "task", live: taskLiveOf({ status: "loading" }) })).toContain("Loading task");
});
test("killswitch primary is destructive; effect Approve primary is neutral", () => {
  const e = pane("effect", { kind: "item" });
  expect(e).toContain(">Effect<");
  expect(primary(e)).toContain('data-variant="primary"');
  expect(primary(e)).toContain("Approve");
  expect(primary(e)).not.toContain('data-variant="destructive"');
  const k = pane("killswitch", { kind: "item" });
  expect(primary(k)).toContain('data-variant="destructive"');
  expect(primary(k)).toContain("Turn off");
});
test("config: ConfigDiff + Apply gated on changes", () => {
  const out = pane("config", { kind: "config", binding: { status: "ready", token: "t", details: { kind: "config", changes: [{ path: "limits.max_workers", from: 2, to: 4 }] } } });
  expect(out).toContain("limits.max_workers");
  expect(primary(out)).toContain("Apply");
  expect(primary(out)).not.toContain('disabled=""');
  expect(primary(pane("config", { kind: "config", binding: { status: "ready", token: "t", details: { kind: "config", changes: [] } } }))).toContain('disabled=""');
});
test("improve: copyable command, plan-blocked: Revise + Reject, never Approve", () => {
  const out = pane("improve", { kind: "item" });
  expect(out).toContain("efk improve promote x --confirm &lt;token&gt;");
  expect(primary(out)).toContain(">Copy<");
  const pb = pane("plan-blocked", { kind: "plan", binding: planB("BLOCK") });
  expect(pb).toContain(">Plan blocked<");
  expect(primary(pb)).toContain("Revise");
  expect(primary(pb)).toContain('disabled=""');
  expect(pb).toContain(">Reject<");
  expect(pb).not.toMatch(/>Approve</);
});
test("AC-12 (rev 2): a decision is a page: evidence in main, actions in data-detail-actions, no drawer, no Esc hint", () => {
  const out = pane("effect", { kind: "item" });
  expect(out).toContain("data-detail-page");
  expect(out).not.toContain("data-slideover");
  expect(out).not.toContain("Esc to close");
  expect(out.indexOf(">Effect<")).toBeLessThan(out.indexOf("data-detail-actions"));
  expect(out.slice(out.indexOf("data-detail-actions"))).toContain(">Approve<");
});

import type { ShellControls } from "@/components/shell/AppShell";
const aside = (data: typeof FULL, _decision: null, controls: ShellControls = p.controls) => html(<InboxView {...p} controls={controls} data={data} />);
test("AC-11: In flight and Get started are main-column panels; no decision open = no panel (AC-2)", () => {
  const full = html(<InboxView {...p} data={FULL} />);
  expect(full).not.toContain("data-slideover");
  expect(full).not.toContain("<aside");
  expect(full).toContain('<section aria-label="In flight"');
  expect(full.indexOf('aria-label="Needs you"')).toBeLessThan(full.indexOf('aria-label="In flight"'));
  const clear = aside(CLEAR, null);
  expect(clear).toContain(">In flight<");
  for (const s of ["building", "verifying"]) for (const i of CLEAR.stages.find((x) => x.id === s)!.items) expect(clear).toContain(i.title);
  expect(clear).toContain(`${CLEAR.stages.find((s) => s.id === "queued")!.count} queued`);
  expect(clear).not.toContain("Factory registered");
  const empty = aside(EMPTY, null, { daemon: "not_installed", killswitch: false });
  expect(empty).toContain('<section aria-label="Get this factory running"');
  expect(empty).toContain("Factory registered");
  expect(empty).toContain("Add a first plan");
  expect(empty).toContain("Install daemon");
  expect(empty).not.toContain('aria-label="In flight"');
  expect(empty).not.toContain("New plan");
  expect(aside(EMPTY, null, { daemon: "running", killswitch: false })).not.toContain("Install daemon");
});

import { ActivityView } from "./Activity";
test("inbox caps activity at 12 rows with View all; Activity view shows every row (T12b)", () => {
  const many = structuredClone(LEGACY);
  many.recent = Array.from({ length: 20 }, (_, i) => ({ ...FULL.recent[0], id: `t${i}` }));
  const inbox = html(<InboxView {...p} data={many} activityHref="#f/efk/activity" />);
  expect(inbox.match(/data-activity-row/g)?.length).toBe(12);
  expect(inbox).toContain('href="#f/efk/activity"');
  expect(inbox).toContain(">View all<");
  expect(html(<ActivityView data={many} lastVisit={null} now={now} />).match(/data-activity-row/g)?.length).toBe(20);
  expect(html(<ActivityView data={LEGACY} lastVisit={null} now={now} />).match(/data-activity-row/g)?.length).toBe(LEGACY.recent.length);
  expect(html(<ActivityView data={FULL} lastVisit={null} now={now} />).match(/data-activity-row/g)?.length).toBe(FULL.activity!.length);
});

const tabs = (out: string) => [...out.matchAll(/role="tab"[^>]*>([^<]+)</g)].map((m) => m[1]);
test("feed: seven kind chips, labelled rows, Auto-releases on autonomous plans (AC-1, AC-3, AC-4, AC-9)", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  expect(tabs(out)).toEqual(["All", "Tasks", "Releases", "Plans", "Effects", "Improve", "Factory"]);
  expect(out).toContain("Released · Merge PR #341");
  expect(out).toContain("eff-8 · git.merge_pr");
  expect(out).toContain("Plan approved · EFK self-improvement");
  expect(out.match(/>Auto-releases</g)?.length).toBe(1);
  expect(out).toContain(`Last ${FULL.activity!.length} events`);
  const off = html(<InboxView {...p} data={{ ...FULL, autonomy: { plans: [] } }} />);
  expect(off).not.toContain("Auto-releases");
  const legacy = html(<InboxView {...p} data={LEGACY} />);
  expect(tabs(legacy)).toEqual(["All", "Released", "Failed", "In progress"]);
  expect(legacy).toContain(`Last ${LEGACY.recent.length} status changes`);
  expect(legacy).not.toContain("Auto-releases");
});
test("activity view subtitle follows the data source", () => {
  expect(html(<ActivityView data={FULL} lastVisit={null} now={now} />)).toContain("Everything the factory did, newest first");
  expect(html(<ActivityView data={LEGACY} lastVisit={null} now={now} />)).toContain("Task status changes, newest first");
});

import { previewControls, shellViews, toShellControls } from "./LiveInbox";
test("controls mapping, preview controls and sidebar views (T12, R6, R7)", () => {
  expect(toShellControls(undefined)).toEqual({ daemon: "unknown", killswitch: null });
  expect(toShellControls({ daemon: { installed: true, running: true }, killswitch: false, maxWorkers: 2 }).daemon).toBe("running");
  expect(toShellControls({ daemon: { installed: true, running: false }, killswitch: true, maxWorkers: 2 })).toEqual({ daemon: "stopped", killswitch: true });
  expect(toShellControls({ daemon: { installed: false, running: false }, killswitch: false, maxWorkers: null }).daemon).toBe("not_installed");
  expect(previewControls("killswitch")).toEqual({ daemon: "running", killswitch: true });
  expect(previewControls("daemon")).toEqual({ daemon: "stopped", killswitch: false });
  expect(previewControls("empty").daemon).toBe("not_installed");
  expect(previewControls("error")).toEqual({ daemon: "unknown", killswitch: null });
  const v = shellViews("efk", FULL);
  expect(v.map((x) => x.label)).toEqual(["Inbox", "Board", "Routines", "Activity", "Health", "Settings"]);
  expect(v[0].count).toBe(FULL.off_path.find((b) => b.id === "needs_you")!.count);
  expect(v.map((x) => x.href)).toEqual(["#f/efk/inbox", "#f/efk/board", "#f/efk/routines", "#f/efk/activity", "#f/efk/health", "#f/efk/settings"]);
});

test("plan-blocked rows read '<plan id> · <n> blockers'; pane note carries the count, never Approve (#388)", () => {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  b.items = [{ id: "plan-blocked:risky", kind: "plan-blocked", title: "Risky plan", status: "draft", since: null, blockers: 2 }];
  const out = html(<InboxView {...p} data={ov} />);
  expect(out).toContain("risky · 2 blockers");
  expect(out).not.toContain("plan-blocked:risky ·");
  expect(out).not.toMatch(/>Approve</);
  const pb = html(<DecisionPageView item={{ ...it("plan-blocked"), blockers: 3 }} details={{ kind: "plan", binding: planB("BLOCK") }} actions={acts} top={null} />);
  expect(pb).toContain("Review blocked · 3 blockers");
  expect(primary(pb)).toContain("Revise");
  expect(pb).not.toMatch(/>Approve</);
});

test("C: Revise is enabled with onRevise; a revising plan reads 'revising' and its button is disabled", () => {
  const a = { busy: false, onRevise: () => {} };
  const pb = html(<DecisionPageView item={{ ...it("plan-blocked"), blockers: 2 }} details={{ kind: "plan", binding: planB("BLOCK") }} actions={a} top={null} />);
  expect(primary(pb)).toContain("Revise");
  expect(primary(pb)).not.toContain('disabled=""');
  const rv = html(<DecisionPageView item={{ ...it("plan-blocked"), status: "revising", blockers: 2 }} details={{ kind: "plan", binding: planB("BLOCK") }} actions={a} top={null} />);
  expect(primary(rv)).toContain("Revising");
  expect(primary(rv)).toContain('disabled=""');
  expect(rv).toContain("The planner is revising it");
  expect(rv).toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Reject</);
  expect(pb).not.toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Reject</);
  expect(pb).toContain(">x</span>");
  expect(pb).not.toContain(">plan-blocked:x</span>");
  const ov = structuredClone(FULL);
  ov.off_path.find((x) => x.id === "needs_you")!.items = [{ id: "plan-blocked:risky", kind: "plan-blocked", title: "Risky plan", status: "revising", since: null, blockers: 2 }];
  expect(html(<InboxView {...p} data={ov} />)).toContain("risky · revising");
});

test("C: a failed revision is a 'Revision failed' decision with Unblock / Cancel", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((x) => x.id === "needs_you")!.items = [{ id: "revise-risky-r1.plan", kind: "task", title: "Revise: Risky plan", status: "blocked_human", since: null }];
  const out = html(<InboxView {...p} data={ov} />);
  expect(out).toContain(">Revision failed<");
  expect(out).not.toContain(">Blocked<");
  const pane = html(<DecisionPageView item={it("task", "revise-risky-r1.plan")} details={{ kind: "task", live: taskLiveOf({ status: "loading" }) }} actions={acts} top={null} />);
  expect(pane).toContain(">Revision failed<");
  expect(primary(pane)).toContain("Unblock");
  expect(html(<DecisionPageView item={it("task", "self.t1")} details={{ kind: "task", live: taskLiveOf({ status: "loading" }) }} actions={acts} top={null} />)).toContain(">Blocked<");
});
test("AC-6 (#391): pipeline strip draws no track behind counts; pipeline CSS keeps node/track layering", async () => {
  const out = html(<InboxView {...p} data={FULL} />);
  expect(out).not.toContain("pipeline-track");
  expect(out.match(/data-count/g)?.length).toBe(6);
  const css = await Bun.file(new URL("../styles.css", import.meta.url)).text();
  expect(css).toMatch(/\.pipeline-node::before\s*\{[^}]*z-index: -1[^}]*background: var\(--card\)/);
  expect(css).toMatch(/\.pipeline-track\s*\{[^}]*z-index: 0/);
});

const relNow = new Date("2026-11-17T23:51:26Z");
const effectAside = (data: typeof FULL, taskId: string | null) => { const details: DecisionDetails = { kind: "effect", taskId: { status: "ready", data: taskId } }; return html(<DecisionPageView item={it("effect", "eff-9")} details={details} actions={acts} release={decisionRelease(data, details, relNow)} plans={data.plans} top={null} />); };
const evidence = (out: string) => out.match(/aria-label="Release evidence"[\s\S]*?<\/ul>/)?.[0] ?? "";
test("release decision shows the evidence checklist and Auto-releases (AC-5, AC-9)", () => {
  const out = effectAside(FULL, "self.t102");
  expect(out).toContain(">Evidence<");
  expect(out).toContain("Recorded when gates passed · a41c9e2");
  expect(out).toContain(">Gates passed<");
  expect(out).toContain("Merges cleanly into main · checked 2 min ago");
  expect(out).toContain("Overlaps with self.t105");
  expect(out).toContain(">Auto-releases<");
  expect(out.indexOf(">Evidence<")).toBeLessThan(out.indexOf(">Details<"));
});
test("merge not checked never reads clean; no Auto-releases without the plan (AC-6, AC-9)", () => {
  const out = effectAside(FULL, "self.t105");
  expect(evidence(out)).toContain("Merge not checked");
  expect(evidence(out)).not.toMatch(/clean/i);
  expect(evidence(out)).toContain("No file overlap with other passed tasks");
  expect(out).not.toContain("Auto-releases");
});
test("no evidence / older binary: effect pane unchanged (AC-8)", () => {
  const plain = html(<DecisionPageView item={it("effect", "eff-9")} details={{ kind: "item" }} actions={acts} plans={LEGACY.plans} top={null} />);
  // The only difference without evidence: the Decision facts name the effect's task.
  const facts = /<section data-facts-group="Decision"[\s\S]*?<\/section>/;
  const noTask = (s: string) => s.replace(facts, "");
  expect(effectAside(LEGACY, "self.t102").match(facts)![0]).toContain(">self.t102<");
  expect(effectAside(FULL, "self.t999").match(facts)![0]).toContain(">self.t999<");
  expect(noTask(effectAside(LEGACY, "self.t102"))).toBe(plain);
  expect(effectAside(FULL, null)).toBe(plain);
  expect(noTask(effectAside(FULL, "self.t999"))).toBe(plain);
  const loading = html(<DecisionPageView item={it("effect", "eff-9")} details={{ kind: "effect", taskId: { status: "loading" } }} actions={acts} release={decisionRelease(FULL, { kind: "effect", taskId: { status: "loading" } }, relNow)} plans={FULL.plans} top={null} />);
  expect(loading).toBe(plain);
  expect(plain).not.toContain(">Evidence<");
});

import { AppShell } from "@/components/shell/AppShell";
import { mergeControls } from "./LiveInbox";
const shell = (controls: ShellControls) => html(<AppShell factories={[]} current="efk" views={[]} view="inbox" controls={controls}><p /></AppShell>);
const status = (out: string) => out.match(/aria-label="Factory status"[\s\S]*?<\/section>/)![0];
test("sidebar autonomy row and payload daemon (AC-10, AC-11, AC-12)", () => {
  const full = mergeControls(FULL, { daemon: "stopped", killswitch: false });
  expect(full).toEqual({ daemon: "running", killswitch: false, autonomy: "1 plan", resources: FULL.daemon.resources });
  expect(status(shell(full))).toMatch(/Autonomy[\s\S]*?>1 plan</);
  expect(status(shell(mergeControls({ ...FULL, autonomy: { plans: [] } }, p.controls)))).toMatch(/Autonomy[\s\S]*?>Off</);
  const legacy = mergeControls(LEGACY, { daemon: "stopped", killswitch: false });
  expect(legacy.daemon).toBe("stopped");
  expect(status(shell(legacy))).not.toContain("Autonomy");
  const unk = mergeControls({ ...CLEAR, daemon: { ...CLEAR.daemon, running: null } }, { daemon: "running", killswitch: false });
  expect(unk.daemon).toBe("unknown");
  expect(status(shell(unk))).toMatch(/Daemon[\s\S]*?>Unknown</);
  const inbox = html(<InboxView {...p} data={CLEAR} controls={unk} />);
  expect(inbox).not.toContain("Daemon is not");
  expect(inbox).not.toContain("Stopped");
});
import { previewProps } from "./OverviewScreen";
test("preview states dunknown and legacy", () => {
  expect((previewProps("dunknown") as { data: typeof FULL }).data.daemon.running).toBe(null);
  expect((previewProps("legacy") as { data: typeof FULL }).data).toBe(LEGACY);
});

const needs = (out: string) => out.match(/aria-label="Needs you"[\s\S]*?<\/section>/)![0];
const rowOf = (out: string, id: string) => needs(out).match(new RegExp(`<li[^>]*>(?:(?!<li)[\\s\\S])*?id="decision-${id.replace(/[.:]/g, "\\$&")}"[\\s\\S]*?</li>`))![0];
test("rev 2: Needs-you rows carry quick actions and a Details button; no drawer", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  const task = rowOf(out, "self.t101");
  expect(task).toMatch(/>Unblock</);
  expect(task).toMatch(/data-variant="destructive-outline"[^>]*>(<[^>]*>)*Cancel</);
  expect(rowOf(out, "plan:billing")).toMatch(/>Approve<span class="sr-only"> Approve plan billing</);
  expect(rowOf(out, "plan:billing")).toMatch(/>Reject</);
  expect(rowOf(out, "eff-9")).toMatch(/data-variant="secondary"[^>]*>(<[^>]*>)*Approve</);
  expect(rowOf(out, "eff-9")).not.toContain('data-variant="destructive"');
  expect(rowOf(out, "eff-9")).not.toContain('data-variant="destructive-outline"');
  // Action buttons (design-system Button, data-slot="button") keep their natural width; the row body itself is a flex-1 layout button.
  expect([...rowOf(out, "plan:billing").matchAll(/<button[^>]*data-slot="button"[^>]*>/g)].map((m) => m[0]).join("")).not.toMatch(/(w-full|flex-1)/);
  for (const id of ["self.t101", "plan:billing", "eff-9", "release:self.t105"]) expect(rowOf(out, id)).toMatch(/>Details</);
  for (const id of ["self.t101", "plan:billing", "eff-9", "release:self.t105"]) expect(rowOf(out, id)).not.toMatch(/<button[^>]*>(<[^>]*>)*[^<]*…/);
  expect(out).not.toContain("data-slideover");
});
test("AC-15: plan chips: task + effect rows with plan_id get one chip with the plans{} title; plan rows and legacy none", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  for (const id of ["self.t101", "eff-9"]) {
    const r = rowOf(out, id);
    expect(r.match(/data-plan-chip/g)?.length).toBe(1);
    expect(r).toContain("EFK self-improvement");
  }
  expect(rowOf(out, "plan:billing")).not.toContain("data-plan-chip");
  const inflight = out.match(/aria-label="In flight"[\s\S]*?<\/section>/)![0];
  expect(inflight).toContain("data-plan-chip");
  const legacy = html(<InboxView {...p} data={LEGACY} />);
  // old efk: no plan_id on inbox items → no row chips (recent[] already carried plan_id, so feed chips are real)
  expect(needs(legacy)).not.toContain("data-plan-chip");
  // no plans{} map (G1 partial): chip falls back to the id, never an invented title
  const noMap = html(<InboxView {...p} data={{ ...FULL, plans: undefined }} />);
  expect(rowOf(noMap, "self.t101")).toMatch(/data-plan-chip[\s\S]*>self</);
});
test("AC-15: activity feed rows: chips only for task/plan/effect events with plan_id", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  const rows = [...out.matchAll(/<li[^>]*data-activity-row[\s\S]*?<\/li>/g)].map((m) => m[0]);
  const withChip = rows.filter((r) => r.includes("data-plan-chip"));
  expect(withChip.length).toBe(2);
  expect(rows.find((r) => r.includes("Tighten review prompt"))).not.toContain("data-plan-chip");
  expect(rows.find((r) => r.includes("limits.max_workers"))).not.toContain("data-plan-chip");
});
test("AC-9: the highlighted row keeps aria-current; long unicode titles stay one truncated line", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "needs_you")!.items[0].title = LONG_UNICODE;
  const out = html(<InboxView {...p} data={ov} selected="eff-9" />);
  expect(rowOf(out, "eff-9")).toContain('aria-current="true"');
  expect(out).toContain("日本語のタイトル");
  expect(out).toMatch(/title="feat\(ui\): 日本語[^"]*" class="truncate/);
});
test("empty inbox: no Needs you, no panel, no chips invented", () => {
  const out = html(<InboxView {...p} data={EMPTY} />);
  expect(out).not.toContain('aria-label="Needs you"');
  expect(out).not.toContain("data-slideover");
  expect(out).not.toContain("data-plan-chip");
});

test("B5: plan rows show the readable title first and the plain plan id as the subtitle", () => {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  b.items = [
    { id: "plan:after-i-send-a-new-request-to-start-a-pl", kind: "plan", title: "Readable titles for plans created from requests", status: "reviewed", since: null },
    { id: "plan:bare", kind: "plan", title: "bare", status: "draft", since: null },
  ];
  const out = html(<InboxView {...p} data={ov} />);
  expect(out).toContain("Readable titles for plans created from requests");
  expect(out).toContain(">after-i-send-a-new-request-to-start-a-pl<");
  expect(out).not.toContain(">plan:after-i-send");
  expect(out.indexOf("Readable titles for plans")).toBeLessThan(out.indexOf(">after-i-send-a-new-request-to-start-a-pl<"));
});

test("C: preview states revise / reviseinbox / revising", () => {
  const n = (s: string) => previewProps(s).data!.off_path.find((x) => x.id === "needs_you")!.items;
  expect(n("revise").map((i) => i.id)).toEqual(["plan-blocked:billing"]);
  expect(n("revising")[0].status).toBe("revising");
  expect(n("reviseinbox").map((i) => i.id)).toEqual(["revise-billing-r1.plan", "plan-blocked:billing"]);
});

test("all-clear: Dismiss button only with onDismissAllClear; hidden when dismissed, rest still renders", () => {
  const plain = html(<InboxView {...p} data={CLEAR} />);
  expect(plain).toContain("You&#x27;re all caught up");
  expect(plain).not.toContain('aria-label="Dismiss"');
  expect(html(<InboxView {...p} data={CLEAR} onDismissAllClear={() => {}} />)).toContain('aria-label="Dismiss"');
  const hidden = html(<InboxView {...p} data={CLEAR} allClearDismissed onDismissAllClear={() => {}} />);
  expect(hidden).not.toContain("all caught up");
  expect(hidden).toContain("data-stage=");
  expect(hidden).toContain("In flight");
  expect(hidden).toContain("Latest activity");
});

test("release row: title, badge, plan chip, task id, Release + Details buttons, counted, no all-clear", () => {
  const ov = structuredClone(CLEAR);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  b.items = [{ id: "release:self.t105", kind: "release", title: "feat(desktop): activity feed chips", status: "verified_pass", since: null, plan_id: "self" }];
  b.count = 1;
  const out = html(<InboxView {...p} data={ov} />);
  const row = out.match(/id="decision-release:self\.t105"[\s\S]*?<\/li>/)![0];
  expect(row).toContain("feat(desktop): activity feed chips");
  expect(row).toContain("Ready to release");
  expect(row).toContain("self.t105");
  expect(row).toContain("EFK self-improvement");
  expect(row).toMatch(/>Release</);
  expect(row).toMatch(/>Details</);
  expect(out).toContain("1 decision");
  expect(out).not.toContain("all caught up");
});
test("release row: busy disables its buttons; a row action error shows code and remediation", () => {
  const out = html(<InboxView {...p} data={FULL} busyRow="release:self.t105" rowError={{ code: "CHECKS_PENDING", message: "wait", remediation: "Wait for checks." }} />);
  const row = out.match(/id="decision-release:self\.t105"[\s\S]*?<\/li>/)![0];
  expect(row.match(/disabled/g)?.length).toBeGreaterThanOrEqual(2);
  expect(out).toContain("CHECKS_PENDING. Wait for checks.");
});
test("plan-blocked pane shows the reviewer's notes and, when revising, the revision line", () => {
  const show = { title: "Plan x", plan: { id: "x", tasks: [] }, review: { verdict: "BLOCK", blocker_count: 1, note_count: 0 }, blockers: [{ id: "B1", text: "no rollback", line: 4 }] };
  const b: Binding = { status: "ready", token: "t", details: { kind: "plan", show } };
  const o = pane("plan-blocked", { kind: "plan", binding: b });
  expect(o).toContain("no rollback");
  expect(o).toContain("line 4");
  expect(o).not.toContain("Revision in progress");
  const rev = html(<DecisionPageView item={{ ...it("plan-blocked"), status: "revising" }} details={{ kind: "plan", binding: b }} actions={acts} top={null} />);
  expect(rev).toContain("Revision in progress");
});
test("killswitch row Turn off and banner are destructive", () => {
  const ov = structuredClone(FULL);
  const ny = ov.off_path.find((b) => b.id === "needs_you")!;
  ny.items = [...ny.items, { ...ny.items[0], id: "killswitch", kind: "killswitch", title: "Killswitch" }];
  const out = html(<InboxView {...p} data={ov} controls={{ daemon: "running", killswitch: true }} />);
  expect(out).toMatch(/data-variant="destructive"[^>]*>(<[^>]*>)*Turn off</);
  expect(rowOf(out, "killswitch")).toMatch(/data-variant="destructive"[^>]*>(<[^>]*>)*Turn off</);
});

const btnLabels = (out: string) => [...out.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").trim());

test("New request: header button, Resume draft with a dot, CTA in the empty Inbox, nothing without onNewRequest", () => {
  const plain = html(<InboxView {...p} data={FULL} onNewRequest={() => {}} />);
  expect(btnLabels(plain)).toContain("New request");
  expect(btnLabels(plain)).not.toContain("Resume draft");
  expect(plain).not.toContain("data-draft-dot");
  expect(plain).toMatch(/<\/h1>[\s\S]*?<\/header>/);
  expect(plain.match(/<header[\s\S]*?<\/header>/)?.[0]).toContain("New request");
  expect(plain).toContain('data-variant="primary"');
  const draft = html(<InboxView {...p} data={FULL} onNewRequest={() => {}} hasDraft />);
  expect(btnLabels(draft)).toContain("Resume draft");
  expect(btnLabels(draft)).not.toContain("New request");
  expect(draft).toMatch(/data-draft-dot="" aria-hidden="true"/);
  const none = html(<InboxView {...p} data={FULL} />);
  expect(btnLabels(none)).not.toContain("New request");
  expect(btnLabels(html(<InboxView {...p} data={EMPTY} />))).not.toContain("New request");
  expect(none).not.toContain("data-composer");
  expect(draft).not.toContain("data-composer");
});

test("New request: empty Inbox CTA and copy", () => {
  const out = html(<InboxView {...p} data={EMPTY} onNewRequest={() => {}} />);
  expect(out).toContain("Nothing to decide yet");
  expect(out).toContain("Send a request; the planner drafts a plan and it lands here for your approval.");
  expect(btnLabels(out).filter((l) => l === "New request").length).toBe(2);
  const draft = html(<InboxView {...p} data={EMPTY} onNewRequest={() => {}} hasDraft />);
  expect(btnLabels(draft).filter((l) => l === "Resume draft").length).toBe(2);
  expect(draft).not.toContain("data-composer");
});

test("plan: Run autonomously sits under Approve, gated like Approve, on no other kind", () => {
  const alt = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?Run autonomously[\s\S]*?<\/button>/)?.[0] ?? "";
  const ok = html(<DecisionPageView item={it("plan")} details={{ kind: "plan", binding: planB("PASS") }} actions={acts} top={null} />);
  expect(alt(ok)).not.toBe("");
  expect(alt(ok)).not.toContain('disabled=""');
  expect(alt(ok)).not.toContain("data-primary-action");
  expect(primary(ok)).not.toContain("autonomously");
  expect(ok.indexOf(">Reject<")).toBeLessThan(ok.indexOf("Run autonomously"));
  expect(alt(html(<DecisionPageView item={it("plan")} details={{ kind: "plan", binding: planB("PASS") }} actions={{ busy: true }} top={null} />))).toContain('disabled=""');
  expect(alt(html(<DecisionPageView item={it("plan")} details={{ kind: "plan", binding: { status: "loading" } }} actions={acts} top={null} />))).toContain('disabled=""');
  const running = html(<DecisionPageView item={it("plan")} details={{ kind: "plan", binding: planB("PASS") }} actions={{ busy: true, autoBusy: true }} top={null} />);
  expect(primary(running)).not.toContain("aria-busy");
  expect(primary(running)).toContain('disabled=""');
  expect(alt(running)).toContain('aria-busy="true"');
  for (const k of ["plan-blocked", "config", "effect", "task"]) expect(pane(k, { kind: "item" })).not.toContain("autonomously");
});

test("plan: a HUMAN-tier plan approves plainly but never runs autonomously", () => {
  const b = planB("PASS");
  if (b.status === "ready" && b.details.kind === "plan") b.details.show.plan.tier = "HUMAN";
  const out = html(<DecisionPageView item={it("plan")} details={{ kind: "plan", binding: b }} actions={acts} top={null} />);
  const alt = out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?Run autonomously[\s\S]*?<\/button>/)?.[0] ?? "";
  expect(primary(out)).not.toContain('disabled=""');
  expect(alt).toContain('disabled=""');
  expect(out).toContain("Tier HUMAN");
});

test("decision page: evidence in main; CTAs, note and decision facts in the right card", () => {
  const item = { ...it("improve", "imp-1"), plan_id: "self", since: "2026-11-17T20:00:00Z" };
  const out = html(<DecisionPageView item={item} details={{ kind: "item" }} actions={acts} plans={FULL.plans} top={null} now="2026-11-17T20:42:10Z" />);
  const main = out.slice(out.indexOf("</header>"), out.indexOf("<aside"));
  expect(main).toContain(">Details<");
  expect(main).not.toContain("Promote it from a terminal");
  const aside = out.match(/<aside aria-label="Decision facts" class="order-first[^"]*"[\s\S]*?<\/aside>/)![0];
  expect(aside.indexOf(">Copy<")).toBeLessThan(aside.indexOf("Promote it from a terminal"));
  expect(aside.indexOf("Promote it from a terminal")).toBeLessThan(aside.indexOf('<section data-facts-group="Decision"'));
  expect(aside).toMatch(/data-fact-row="Waiting for you"[\s\S]*?>42m 10s</);
  expect(aside).not.toContain('data-fact-row="Kind"');
  expect(aside).not.toContain('data-fact-row="Plan"');
  const eff = html(<DecisionPageView item={it("effect", "eff-9")} details={{ kind: "effect", taskId: { status: "ready", data: "self.t102" } }} actions={acts} plans={FULL.plans} top={null} />);
  expect(eff).toMatch(/data-fact-row="Task"[\s\S]*?>self\.t102</);
  expect(eff.slice(eff.indexOf("</header>"), eff.indexOf("<aside"))).not.toContain("bg-panel");
});

test("stuck review without its task: the log line and note stay in main, not an empty card", () => {
  const out = html(<DecisionPageView item={{ ...it("plan-stuck", "plan-stuck:p"), error_code: "NO_RESULT", log_line: "boom" }} details={{ kind: "item" }} actions={acts} top={null} now="2026-11-17T20:00:00Z" />);
  const main = out.slice(out.indexOf("</header>"), out.indexOf("<aside"));
  expect(main).toContain(">boom<");
  expect(main).toContain("Review stuck · NO_RESULT");
  expect(out.slice(out.indexOf("<aside"))).not.toContain(">boom<");
});
