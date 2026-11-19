import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { OverviewView, STAGE_META, ago, recentStatus } from "./Overview";
import { FactoryNav } from "./OverviewScreen";
import { previewRows } from "./factories.fixtures";
import { minutesPerTask, defaultStage, keepSelection, nextTab, stageItems } from "./overviewLayout";
import { EMPTY, FULL, LONG_UNICODE, PARTIAL } from "./overview.fixtures";
import { pickFactory, previewProps } from "./OverviewScreen";
import { previewStateFor } from "../App";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const stageCount = (out: string, id: string) => out.match(new RegExp(`data-stage="${id}"[\\s\\S]*?data-count[^>]*>([^<]*)<`))?.[1];

test("numbers match the payload: stage counts and metric values (AC-13)", () => {
  const out = html(<OverviewView data={FULL} />);
  for (const s of FULL.stages) expect(stageCount(out, s.id)).toBe(String(s.count));
  expect(out).toMatch(/data-metric-chart="In flight"[\s\S]*?data-value[^>]*>17<span[^>]*> tasks</);
  expect(out).toMatch(/data-metric-chart="Released \(7d\)"[\s\S]*?data-value[^>]*>15</);
  expect(out).toMatch(/data-metric-chart="Pass rate"[\s\S]*?data-value[^>]*>92<span[^>]*>\.4 %</);
  expect(out).toMatch(/data-metric-chart="Time per task"[\s\S]*?data-value[^>]*>100<span[^>]*> min \/ task</);
  // deltas from metrics.deltas, never recomputed
  expect(out).toContain("+5 7d");
  expect(out).toContain("+1 7d");
  expect(out).toContain("+4.4 pt 7d");
  expect(out).toContain("\u2212500 min 7d");
  // no off-path chips in the pipeline card
  expect(out).not.toContain("data-off-path");
  expect(out).not.toContain('aria-label="Retrying');
});

test("metric charts sit outside the Recent tasks card, each in its own card", () => {
  const out = html(<OverviewView data={FULL} />);
  const recent = out.slice(out.indexOf('aria-label="Recent tasks"'));
  const recentCard = recent.slice(0, recent.indexOf("</section>"));
  expect(recentCard).not.toContain("data-metric-chart");
  expect(out.indexOf("data-metric-chart")).toBeLessThan(out.indexOf('aria-label="Recent tasks"'));
});

test("stage tabs keep their stage tone colours", () => {
  const out = html(<OverviewView data={FULL} />);
  const tab = (id: string) => out.match(new RegExp(`<button[^>]*data-stage="${id}"[^>]*><span[^>]*>`))![0];
  expect(tab("building")).toContain("bg-running-fill");
  expect(tab("verifying")).toContain("bg-running-fill");
  expect(tab("released")).toContain("bg-ok-fill");
  expect(tab("planning")).toContain("bg-canvas");
  expect(tab("queued")).toContain("bg-panel");
});

test("stages render in contract order with labels; no stage bar", () => {
  const out = html(<OverviewView data={FULL} />);
  const ids = [...out.matchAll(/data-stage="([a-z_]+)"/g)].map((m) => m[1]);
  expect(ids).toEqual(["planning", "queued", "building", "verifying", "passed", "released"]);
  for (const m of Object.values(STAGE_META)) expect(text(out)).toContain(m.label);
  expect(out).not.toContain("data-stage-bar");
  expect(out.match(/data-metric-chart=/g)?.length).toBe(4);
  expect(out).toContain('aria-label="Planning, 4 items"');
  expect(out).toContain('aria-label="Building, 3 items"');
});

test("needs you lists items with count badge", () => {
  const t = text(html(<OverviewView data={FULL} />));
  expect(t).toContain("Needs you 3");
  expect(t).toContain("feat(cli): factories --json for desktop");
  expect(t).toContain("Approve plan billing");
});

test("recent: every row the payload carries, in a scrolling list; PR numbers, status text, relative time", () => {
  const many = { ...FULL, recent: [...FULL.recent, ...FULL.recent.map((r) => ({ ...r, id: r.id + "x" }))] };
  const n = many.recent.length;
  expect(n).toBeGreaterThan(10);
  const out = html(<OverviewView data={many} />);
  const section = out.match(/<section aria-label="Recent tasks"[\s\S]*?<\/section>/)![0];
  expect(section.match(/<li /g)?.length).toBe(n);
  expect(section).toMatch(/<ul data-recent-items="true" class="[^"]*max-h-96 overflow-y-auto/);
  expect(text(section)).toContain("#341");
  expect(text(section)).toContain("self.t104 · Released · 4 min ago");
  expect(text(section)).toContain(`Last ${n} status changes`);
});

test("loading: 6 stage skeletons, 10 recent skeletons, metrics busy (AC-12)", () => {
  const out = html(<OverviewView loading />);
  const pipe = out.slice(out.indexOf('aria-label="Pipeline stages"'));
  expect(pipe.match(/data-skeleton="true" class="skeleton h-16/g)?.length).toBe(6);
  expect(out.match(/data-skeleton="true" class="skeleton h-12/g)?.length).toBe(10);
  expect(out.match(/aria-busy="true"/g)!.length).toBeGreaterThanOrEqual(4);
});

test("empty factory: zero rows, caption, 'No tasks yet', daemon not installed (AC-12)", () => {
  const out = html(<OverviewView data={EMPTY} onInstallDaemon={() => {}} />);
  const t = text(out);
  expect(t).toContain("Nothing in the pipeline yet. Approve a plan to start.");
  expect(t).toContain("No tasks yet");
  expect(t).toContain("Nothing in Planning.");
  for (const s of EMPTY.stages) expect(stageCount(out, s.id)).toBe("0");
  expect(t).toContain("Not installed");
  expect(t).toContain("The daemon is not installed for this factory.");
  expect(t).toContain("Install daemon");
  expect(out).toContain("Pass rate: no data");
});

test("stale keeps data and shows badge (AC-12)", () => {
  const t = text(html(<OverviewView data={FULL} stale staleMinutes={3} />));
  expect(t).toContain("Stale · updated 3 min ago");
  expect(text(html(<OverviewView data={FULL} stale staleMinutes={0} />))).toContain("Stale · updated just now");
  expect(text(html(<OverviewView data={FULL} stale staleMinutes={0} />))).not.toContain("updated 0 min");
  expect(t).toContain("Pipeline");
});

test("error: efk missing and NOT_A_FACTORY with remediation; data panels hidden (AC-9, AC-12)", () => {
  const a = text(html(<OverviewView error={{ code: "NOT_INSTALLED", message: "efk not found" }} onRetry={() => {}} />));
  expect(a).toContain("Couldn't read the factory. NOT_INSTALLED");
  expect(a).toContain("Install the efk CLI");
  expect(a).toContain("Retry");
  expect(a).not.toContain("Recent tasks");
  const b = html(<OverviewView error={{ code: "NOT_A_FACTORY", message: "nope", remediation: "Run `efk init` in this folder." }} onRetry={() => {}} />);
  expect(text(b)).toContain("Couldn't read the factory. NOT_A_FACTORY");
  expect(text(b)).toContain("Run `efk init` in this folder.");
  expect(b).toContain('role="alert"');
  const c = text(html(<OverviewView error={{ code: "WEIRD", message: "raw message" }} />));
  expect(c).toContain("raw message");
});

test("error after a success keeps data (stale path, not error panel)", () => {
  const t = text(html(<OverviewView data={FULL} error={{ code: "COMMAND_FAILED", message: "x" }} stale />));
  expect(t).not.toContain("Couldn't read the factory");
  expect(t).toContain("Recent tasks");
});

test("partial: null metrics, gaps, huge counts, long unicode title (AC-12)", () => {
  const out = html(<OverviewView data={PARTIAL} />);
  expect(out).toContain("Pass rate: no data");
  expect(out).toMatch(/data-metric-chart="In flight"[\s\S]*?data-value[^>]*>1,234,590</);
  expect(stageCount(out, "queued")).toBe("1,234,567");
  expect(out).toContain(`title="${LONG_UNICODE}"`);
  expect(text(out)).toContain("#123456");
  // pass-rate delta null → no delta label on that card
  const pass = out.slice(out.indexOf('data-metric-chart="Pass rate"'), out.indexOf('data-metric-chart="Time per task"'));
  expect(pass).not.toContain("data-delta");
});

test("helpers: status mapping, relative time, factory pick, preview routing", () => {
  expect(recentStatus("released")).toEqual({ status: "ok", label: "Released" });
  expect(recentStatus("blocked_human").label).toBe("Needs you");
  expect(recentStatus("verified_fail").label).toBe("Retrying");
  expect(recentStatus("weird").label).toBe("Queued");
  const now = "2026-11-17T12:00:00Z";
  expect(ago("2026-11-17T11:59:30Z", now)).toBe("just now");
  expect(ago("2026-11-17T11:00:00Z", now)).toBe("1 h ago");
  expect(ago("2026-11-15T12:00:00Z", now)).toBe("2 d ago");
  expect(ago("2026-11-17T13:00:00Z", now)).toBe("just now");
  expect(ago(null, now)).toBe("");
  expect(ago("garbage", now)).toBe("");
  expect(pickFactory([{ id: "a", name: "", valid: false, missing: false }, { id: "b", name: "B", valid: true, missing: false }])?.id).toBe("b");
  expect(pickFactory([])).toBeNull();
  expect(previewStateFor("#overview?state=empty")).toBe("empty");
  expect(previewStateFor("")).toBe("full");
  expect(previewProps("notfactory").error?.code).toBe("NOT_A_FACTORY");
});

test("P2b QA fixes: skeleton stages busy, no empty status region, empty recent has no caption", () => {
  const l = html(<OverviewView loading />);
  expect(l).toMatch(/<ol aria-label="Pipeline stages" aria-busy="true"/);
  const f = html(<OverviewView data={FULL} onSelectStage={() => {}} />);
  expect(f).not.toMatch(/role="status"[^>]*>(<svg[\s\S]*?<\/svg>)?<span class="sr-only"><\/span>/);
  expect(f).not.toContain('<span class="sr-only"></span>');
  const e = text(html(<OverviewView data={{ ...EMPTY, recent: [] }} />));
  expect(e).not.toContain("status changes");
});

test("owner feedback: metric cards 2-up below lg, one row of 4 from lg (1024px)", () => {
  const out = html(<OverviewView data={FULL} />);
  const grid = out.match(/<div class="([^"]*)"><div data-metric-chart/)?.[1] ?? "";
  expect(grid.split(" ")).toEqual(expect.arrayContaining(["grid-cols-2", "lg:grid-cols-4"]));
  expect(grid).not.toContain("xl:grid-cols-4");
});

test("owner feedback: Needs you column is 0.85x the old 2/5 track at a 1280px window", async () => {
  const out = html(<OverviewView data={FULL} />);
  expect(out).toContain("lg:grid-cols-overview");
  const { compileCss } = await import("../ds/compile");
  const css = await compileCss(["lg:grid-cols-overview"]);
  const m = css.match(/minmax\(0,\s*(\d+)fr\)\s+minmax\(0,\s*(\d+)fr\)/)!;
  const [main, side] = [Number(m[1]), Number(m[2])];
  // 1280 window - 2x24 padding = 1232 content; gap-6 = 24px.
  const old = ((1232 - 4 * 24) * 2) / 5 + 24;
  const now = ((1232 - 24) * side) / (main + side);
  expect(now / old).toBeCloseTo(0.85, 3);
});

test("running spinner: recent claimed/submitted rows spin; selected Building panel spins its items", () => {
  const out = html(<OverviewView data={FULL} onSelectStage={() => {}} selected="building" />);
  const recent = out.match(/<section aria-label="Recent tasks"[\s\S]*?<\/section>/)![0];
  expect(recent.match(/animate-spin/g)?.length).toBe(2);
  expect(recent).not.toContain('role="status"');
  expect(text(recent)).toContain("self.t99 · Building");
  expect(text(recent)).toContain("self.t100 · Verifying");
  const panel = out.match(/<div role="tabpanel"[\s\S]*?<\/ul>/)![0];
  expect(panel.match(/animate-spin/g)?.length).toBe(3);
  const queued = html(<OverviewView data={FULL} selected="queued" />).match(/<div role="tabpanel"[\s\S]*?<\/ul>/)![0];
  expect(queued).not.toContain("animate-spin");
});

const h2s = (out: string) => [...out.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]);

test("AC-1: main column is 4 metric cards then the Recent tasks card, no stage rows", () => {
  const out = html(<OverviewView data={FULL} />);
  const main = out.match(/<section aria-label="Recent tasks"[\s\S]*?<\/section>/)![0];
  expect(main).not.toContain("data-metric-chart");
  expect(main).not.toContain("data-stage=");
  expect(main).toContain("self.t104");
  expect(out.match(/data-metric-chart=/g)?.length).toBe(4);
});

test("AC-5: no Controls card in the right column; order is Needs you, Pipeline (Daemon first when not installed)", () => {
  const withButton = html(<OverviewView data={FULL} controls={<button aria-haspopup="dialog">Daemon running</button>} />);
  expect(h2s(withButton)).toEqual(["Recent tasks", "Needs you", "Pipeline"]);
  expect(h2s(html(<OverviewView data={FULL} />))).toEqual(["Recent tasks", "Needs you", "Pipeline"]);
  expect(h2s(html(<OverviewView data={EMPTY} />))).toEqual(["Recent tasks", "Daemon", "Needs you", "Pipeline"]);
  expect(text(withButton)).not.toContain("Daemon installed");
});

test("AC-3: headings read Overview, Controls, Pipeline; no Factory-prefixed titles", () => {
  const out = html(<OverviewView data={FULL} error={null} />);
  expect(out).toMatch(/<h1[^>]*>Overview<\/h1>/);
  expect(text(out)).not.toMatch(/Factory (overview|controls|pipeline)/);
  expect(text(html(<OverviewView error={{ code: "NOT_INSTALLED", message: "x" }} />))).toContain("Pipeline");
});

test("AC-4: one tablist of 6 tabs, counts match, accessible names, default selection", () => {
  const out = html(<OverviewView data={FULL} />);
  expect(out.match(/role="tablist"/g)?.length).toBe(1);
  expect(out.match(/role="tab"/g)?.length).toBe(6);
  for (const s of FULL.stages) expect(stageCount(out, s.id)).toBe(String(s.count));
  expect(out).toContain('aria-label="Building, 3 items"');
  expect(out).toContain('aria-label="Released (7d), 15 items"');
  const one = { ...FULL, stages: FULL.stages.map((s) => (s.id === "building" ? { ...s, count: 1, items: s.items.slice(0, 1) } : s)) };
  expect(html(<OverviewView data={one} />)).toContain('aria-label="Building, 1 item"');
  for (const l of ["Plan", "Queued", "Build", "Verify", "Passed", "Released"]) expect(text(out)).toContain(` ${l} `);
  expect(out).toMatch(/id="stage-tab-planning"[^>]*aria-selected="true"/);
  expect(out).toMatch(/id="stage-tab-queued"[^>]*aria-selected="false"/);
  // default: first non-empty stage
  const skip = { ...FULL, stages: FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: 0, items: [] } : s)) };
  expect(html(<OverviewView data={skip} />)).toMatch(/id="stage-tab-queued"[^>]*aria-selected="true"/);
});

test("AC-5: selected stage shows items, Open board only when more, Nothing in <stage> when empty", () => {
  const q = html(<OverviewView data={FULL} selected="queued" onSelectStage={() => {}} />);
  const panel = q.match(/<div role="tabpanel"[\s\S]*?<\/div><\/div>|<div role="tabpanel"[\s\S]*$/)![0];
  expect(text(panel)).toContain("Queued · 6 items · newest first");
  expect(text(panel)).toContain("Sidecar health check");
  expect(text(panel)).toContain("self.t110 3 h ago");
  expect(text(panel)).toContain("Showing 3 of 6 · Open board");
  const p = html(<OverviewView data={FULL} selected="passed" />);
  expect(text(p)).toContain("Showing 1 of 6");
  const r = html(<OverviewView data={{ ...FULL, stages: FULL.stages.map((s) => (s.id === "released" ? { ...s, count: 1 } : s)) }} selected="released" />);
  expect(text(r)).not.toContain("Open board");
  expect(text(html(<OverviewView data={EMPTY} />))).toContain("Nothing in Planning.");
  expect(text(html(<OverviewView data={EMPTY} selected="verifying" />))).toContain("Nothing in Verifying.");
});

test("stageItems, defaultStage, keepSelection, nextTab (AC-5, AC-6)", () => {
  const queued = FULL.stages.find((s) => s.id === "queued")!;
  const { shown, more } = stageItems(queued);
  expect(shown.length).toBe(3);
  expect(more).toBe(3);
  const big = { ...queued, count: 9, items: Array.from({ length: 8 }, (_, i) => ({ ...queued.items[0], id: `x${i}` })) };
  expect(stageItems(big).shown.length).toBe(8);
  expect(stageItems(big).more).toBe(1);
  for (const s of EMPTY.stages) expect(stageItems(s)).toEqual({ shown: [], more: 0 });
  expect(defaultStage(FULL.stages)).toBe("planning");
  expect(defaultStage(EMPTY.stages)).toBe("planning");
  expect(defaultStage(FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: 0 } : s)))).toBe("queued");
  expect(keepSelection("building", EMPTY.stages)).toBe("building");
  expect(keepSelection(null, FULL.stages)).toBe("planning");
  expect(keepSelection("bogus" as never, FULL.stages)).toBe("planning");
  expect(nextTab(5, "ArrowRight")).toBe(0);
  expect(nextTab(0, "ArrowLeft")).toBe(5);
  expect(nextTab(3, "Home")).toBe(0);
  expect(nextTab(3, "End")).toBe(5);
  expect(nextTab(3, "x")).toBe(3);
});

test("recent rows are buttons; drawer snapshot and sheet markup (AC-7)", async () => {
  const { drawerSnapshot } = await import("./overviewLayout");
  const { taskShowArgv } = await import("../actions");
  const { SnapshotSummary } = await import("./TaskActions");
  const { Modal } = await import("./NeedsYouActions");
  const out = html(<OverviewView data={FULL} />);
  expect((out.match(/data-recent-row/g) ?? []).length).toBe(Math.min(10, FULL.recent.length));
  expect(out).toContain("click a task for details");
  const r = FULL.recent[0];
  const snap = drawerSnapshot(r);
  expect(snap).toMatchObject({ id: r.id, title: r.title, planId: r.plan_id, pr: r.pr });
  const md = text(html(<SnapshotSummary snap={snap} />));
  for (const v of [r.id, r.title, r.plan_id]) expect(md).toContain(v);
  if (r.pr !== null) expect(md).toContain(`#${r.pr}`);
  expect(html(<Modal title="T" sheet onClose={() => {}}>x</Modal>)).toContain("data-sheet");
  expect(html(<Modal title="T" onClose={() => {}}>x</Modal>)).not.toContain("data-sheet");
  expect(html(<Modal title="T" onClose={() => {}}>x</Modal>)).toContain("m-auto w-full max-w-lg");
  expect(taskShowArgv("t-1")).toEqual(["task", "show", "t-1"]);
});

test("AC-3: breadcrumb link then switcher; no back button or factory-name line", () => {
  const rows = previewRows("many");
  const nav = <FactoryNav route={{ kind: "overview", id: rows[0].id }} rows={rows} />;
  const out = html(<OverviewView data={FULL} factoryName="my-factory" nav={nav} />);
  expect(out).toContain('aria-label="Breadcrumb"');
  expect(out).toMatch(/<a href="#factories"[^>]*>All factories<\/a>/);
  expect(out.indexOf("All factories")).toBeLessThan(out.indexOf("aria-haspopup"));
  expect(out.match(/All factories/g)?.length).toBe(1);
  expect(out).not.toMatch(/<button[^>]*>[^<]*(<svg[\s\S]*?<\/svg>)?\s*All factories/);
  expect(out).not.toContain("my-factory");
  expect(out.indexOf("Breadcrumb")).toBeLessThan(out.indexOf("<h1"));
});

test("AC-7: minutesPerTask and the Time per task card", () => {
  expect(minutesPerTask(0.4)).toBe(150);
  expect(minutesPerTask(0)).toBeNull();
  expect(minutesPerTask(null)).toBeNull();
  const out = html(<OverviewView data={EMPTY} />);
  expect(out).toContain('data-metric-chart="Time per task"');
  expect(out).toContain("Time per task: no data");
  expect(text(html(<OverviewView data={FULL} />))).toContain("min / task");
});

test("AC-2: rows keep payload order with a trailing relative time", () => {
  const out = html(<OverviewView data={FULL} selected="queued" />);
  expect(out.match(/data-when/g)?.length).toBe(3);
  expect(out).toContain(">3 h ago<");
});

test("AC-6: six nodes in one tablist with a track; ring on selected; reduced-motion CSS", async () => {
  const out = html(<OverviewView data={FULL} selected="building" />);
  expect(out.match(/role="tablist"/g)?.length).toBe(1);
  expect(out).toContain("data-pipeline-track");
  expect(out.match(/role="tab"/g)?.length).toBe(6);
  expect(out.match(/ring-2 ring-ink/g)?.length).toBe(1);
  expect(out).toMatch(/data-stage="building"[\s\S]*?bg-running-fill/);
  expect(out).toMatch(/data-stage="released"[\s\S]*?bg-ok-fill/);
  const css = await Bun.file(new URL("../styles.css", import.meta.url)).text();
  expect(out).toMatch(/class="[^"]*pipeline-node[^"]*"/);
  expect(out).toMatch(/role="tablist"[^>]*class="[^"]*\bz-10\b/);
  expect(css).toMatch(/\.pipeline-node::before\s*\{[^}]*z-index: -1[^}]*background: var\(--card\)/);
  expect(css).toMatch(/\.pipeline-track\s*\{[^}]*z-index: 0/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*\.pipeline-track[^}]*\.pipeline-glow[^}]*animation: none/);
});

test("stage and Needs you lists scroll, show every item, and rows open details only when actions are wired", () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `self.t${i}`, kind: "task", title: `T${i}`, status: "queued", since: null }));
  const big = { ...FULL, stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 30, task_count: 30, items } : s)) };
  const ctx = { call: async () => null, factory: "f", onDone: () => {} };
  const out = html(<OverviewView data={big} selected="queued" actions={ctx} />);
  const list = out.match(/<ul data-stage-items[\s\S]*?<\/ul>/)![0];
  expect(list).toMatch(/class="[^"]*max-h-96 overflow-y-auto/);
  expect(list.match(/<li /g)?.length).toBe(30);
  expect(list.match(/data-row-button/g)?.length).toBe(30);
  expect(list).toContain('id="stage-row-self.t29"');
  expect(text(out)).not.toContain("Showing");
  const needs = out.match(/<ul data-needs-items[\s\S]*?<\/ul>/)![0];
  const nb = FULL.off_path.find((b) => b.id === "needs_you")!;
  expect(needs).toMatch(/class="[^"]*max-h-96 overflow-y-auto/);
  expect(needs.match(/data-row-button/g)?.length).toBe(nb.items.length);
  expect(text(out)).toContain("click an item for details");
  // static preview (no actions): rows stay plain
  expect(html(<OverviewView data={big} selected="queued" />)).not.toContain("data-row-button");
});

test("ItemDrawer routes by kind; planIdOf strips the plan: prefix", async () => {
  const { planIdOf } = await import("./TaskActions");
  expect(planIdOf("plan:p1")).toBe("p1");
  expect(planIdOf("p1")).toBe("p1");
});
