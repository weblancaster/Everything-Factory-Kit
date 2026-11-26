import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { BoardView, boardHash, stageFromHash, toggleStage } from "./Board";
import { STAGE_META } from "./Overview";
import { FULL } from "./overview.fixtures";
import { STAGE_IDS, type Overview } from "@/overview";
import { routeFor } from "../App";
import { boardHashFor, parseRoute } from "@/routes";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("routing: #board?stage=<id> (AC-11)", () => {
  expect(routeFor("#board?stage=queued")).toBe("board");
  expect(routeFor("#board")).toBe("board");
  expect(routeFor("#overview")).toBe("home");
  expect(stageFromHash("#board?stage=building")).toBe("building");
  expect(stageFromHash("#board?stage=nope")).toBeNull();
  expect(stageFromHash("#board")).toBeNull();
  for (const id of STAGE_IDS) expect(stageFromHash(boardHash(id))).toBe(id);
});

test("board lists that stage's items from the overview payload, not reclassified (AC-11)", () => {
  for (const s of FULL.stages) {
    const out = html(<BoardView data={FULL} stages={[s.id]} onBack={() => {}} />);
    const t = text(out);
    expect(t).toContain(STAGE_META[s.id].label);
    expect((out.match(/<ul data-board-items[\s\S]*?<\/ul>/)?.[0].match(/<li /g)?.length ?? 0)).toBe(s.items.length);
    for (const it of s.items) expect(t).toContain(it.title || it.id);
    expect(t).toContain(`${s.count} items`);
  }
  expect(text(html(<BoardView data={FULL} stages={["queued"]} onBack={() => {}} />))).toContain("Back to overview");
});

test("'Showing 20 of N' only when N > items", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `self.t${i}`, kind: "task", title: `T${i}`, status: "queued", since: null }));
  const big: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 25, task_count: 25, items } : s)) };
  expect(text(html(<BoardView data={big} stages={["queued"]} onBack={() => {}} />))).toContain("Showing 20 of 25");
  expect(text(html(<BoardView data={FULL} stages={["building"]} onBack={() => {}} />))).not.toContain("Showing");
});

test("empty stage, loading", () => {
  const z: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "passed" ? { ...s, count: 0, task_count: 0, items: [] } : s)) };
  expect(text(html(<BoardView data={z} stages={["passed"]} onBack={() => {}} />))).toContain("Nothing in this stage");
  expect(html(<BoardView loading stages={["queued"]} onBack={() => {}} />)).toContain('aria-busy="true"');
});

test("owner feedback: running board items show aria-hidden spinner + status text", () => {
  for (const stage of ["building", "verifying"] as const) {
    const out = html(<BoardView data={FULL} stages={[stage]} onBack={() => {}} />);
    const list = out.match(/<ul data-board-items[\s\S]*?<\/ul>/)![0];
    const n = FULL.stages.find((s) => s.id === stage)!.items.length;
    expect(list.match(/animate-spin motion-reduce:animate-pulse/g)?.length).toBe(n);
    expect(list).not.toContain('role="status"');
    expect(text(list)).toContain(stage === "building" ? "Building" : "Verifying");
  }
  expect(html(<BoardView data={FULL} stages={["queued"]} onBack={() => {}} />)).not.toContain("animate-spin");
});

const chipsOf = (out: string) => [...out.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => [text(m[2]).trim(), m[1]]);
const panels = (out: string) => STAGE_IDS.filter((id) => out.includes(`<h2`) && text(out).includes(STAGE_META[id].sub));

test("renders selected stages only, in STAGE_IDS order", () => {
  const out = html(<BoardView data={FULL} stages={["building", "queued"]} onStages={() => {}} />);
  expect((out.match(/<ul data-board-items/g) ?? []).length).toBe(2);
  expect(out.indexOf(STAGE_META.queued.sub)).toBeLessThan(out.indexOf(STAGE_META.building.sub));
  expect(text(out)).not.toContain(STAGE_META.released.sub);
  const pressed = Object.fromEntries(chipsOf(out).map(([l, p]) => [l.replace(/\s*\d.*$/, ""), p]));
  expect(pressed.All).toBe("false");
  expect(pressed[STAGE_META.queued.label]).toBe("true");
  expect(pressed[STAGE_META.passed.label]).toBe("false");
  expect(chipsOf(out).length).toBe(STAGE_IDS.length + 1);
  expect(panels(out).length).toBeGreaterThan(0);
});

test("no selection shows every stage with All pressed", () => {
  const out = html(<BoardView data={FULL} stages={[]} onStages={() => {}} />);
  expect(chipsOf(out)[0]).toEqual(["All", "true"]);
  for (const s of FULL.stages) expect(text(out)).toContain(STAGE_META[s.id].label);
});

test("toggle updates the selection; last deselect and select-all reset to All", () => {
  expect(toggleStage([], "queued")).toEqual(["queued"]);
  expect(toggleStage(["queued"], "building")).toEqual(["queued", "building"]);
  expect(toggleStage(["building", "queued"], "queued")).toEqual(["building"]);
  expect(toggleStage(["queued"], "queued")).toEqual([]);
  expect(toggleStage(STAGE_IDS.filter((i) => i !== "released"), "released")).toEqual([]);
});

test("hash: legacy single stage, multi stage, unknown", () => {
  expect(parseRoute("#board?stage=queued")).toEqual({ kind: "board", id: null, stages: ["queued"] });
  expect(parseRoute("#f/a/board?stage=building,queued")).toEqual({ kind: "board", id: "a", stages: ["queued", "building"] });
  expect(parseRoute("#board")).toEqual({ kind: "board", id: null, stages: [] });
  expect(boardHashFor("a", toggleStage(["queued"], "building"))).toBe("#f/a/board?stage=queued,building");
});

test("each selected stage has its own empty state", () => {
  const z: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "passed" || s.id === "released" ? { ...s, count: 0, task_count: 0, items: [] } : s)) };
  const out = text(html(<BoardView data={z} stages={["passed", "released", "queued"]} />));
  expect(out.match(/Nothing in this stage/g)?.length).toBe(2);
});

test("error and loading states unchanged with chips", () => {
  expect(html(<BoardView loading stages={[]} onStages={() => {}} />)).toContain('aria-busy="true"');
  expect(text(html(<BoardView stages={[]} error={{ code: "E_X", message: "m" } as never} />))).toContain("Couldn't read the factory. E_X");
});

// Planning rows open the read-only plan sheet (StaticMarkup: no DOM, so wiring is asserted via markup + the argv helper).
const rowButtons = (out: string) => [...out.matchAll(/<button[^>]*data-row-button[^>]*>/g)].map((m) => m[0]);
const actionsCtx = { call: async () => ({}), factory: "f", onDone: () => {} };

test("planning plan rows are native buttons named 'Open plan <title>'; absent without actions (AC1, AC4)", () => {
  const withActions = html(<BoardView data={FULL} stages={["planning"]} actions={actionsCtx} />);
  const btns = rowButtons(withActions);
  const plans = FULL.stages.find((s) => s.id === "planning")!.items.filter((i) => i.kind === "plan");
  expect(plans.length).toBeGreaterThan(0);
  expect(btns.length).toBe(plans.length);
  for (const p of plans) expect(btns.some((b) => b.includes(`aria-label="Open plan ${p.title || p.id}"`) && b.includes('type="button"') && b.includes("focus-visible:ring-accent"))).toBe(true);
  expect(rowButtons(html(<BoardView data={FULL} stages={["planning"]} />)).length).toBe(0);
  expect(rowButtons(html(<BoardView data={FULL} stages={["queued"]} actions={actionsCtx} />)).length).toBe(0);
  expect(text(withActions)).toContain("Details"); // task row controls survive
});

test("plan sheet: titled 'Plan <id>', Loading plan, read-only, argv plan show <bare id> (AC1-3)", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { ItemDrawer } = await import("./TaskActions");
  const { planShowArgv, planIdOf } = await import("@/actions");
  const out = html(
    <QueryClientProvider client={new QueryClient()}>
      <ItemDrawer ctx={actionsCtx} item={{ id: "plan:billing", kind: "plan", title: "billing", status: "reviewed" }} onClose={() => {}} />
    </QueryClientProvider>,
  );
  expect(text(out)).toContain("Plan billing");
  expect(text(out)).toContain("Loading plan");
  expect(out).toContain(`aria-label="Close"`); // header X (SlideOver); no text Close since #460
  expect(out).not.toMatch(/Approve|Revise/);
  expect(planShowArgv(planIdOf("plan:billing"))).toEqual(["plan", "show", "billing"]);
});

test("plan sheet error state shows the ErrorLine without throwing (AC2)", async () => {
  const { PlanDrawerBody } = await import("./TaskActions");
  const out = html(<PlanDrawerBody show={{ isPending: false, error: { code: "COMMAND_FAILED", message: "boom" } }} />);
  expect(text(out)).toContain("COMMAND_FAILED");
});

test("planning bucket lists a planner task by its readable request title (not empty)", () => {
  const it = { id: "ask-billing.plan", kind: "task", title: "Add CSV export to billing", status: "queued", since: null, plan_id: "ask-billing" };
  const d: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: 1, task_count: 1, items: [it] } : s)) };
  const t = text(html(<BoardView data={d} stages={["planning"]} />));
  expect(t).toContain("Add CSV export to billing");
  expect(t).toContain("Waiting for planner");
  expect(t).not.toContain("Nothing in this stage");
});

test("a plan being revised renders in Planning with a Revising badge", () => {
  const item = { id: "x", kind: "plan", title: "Plan X", status: "revising", since: null };
  const d: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: 1, task_count: 0, items: [item] } : s)) };
  const t = text(html(<BoardView data={d} stages={["planning"]} onBack={() => {}} />));
  expect(t).toContain("Plan X");
  expect(t).toContain("Revising");
});

test("pipeline screen has no breadcrumb: no 'All factories' link or factory switcher above the title", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { OverviewScreen } = await import("./OverviewScreen");
  const store = new Map<string, string>();
  const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  const g = globalThis as Record<string, unknown>;
  const had = "window" in g;
  g.window = { localStorage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {}, location: { hash: "#board" } };
  let out: string;
  try {
    out = html(
      <QueryClientProvider client={new QueryClient()}>
        <OverviewScreen hash="#board" previewState="full" />
      </QueryClientProvider>,
    );
  } finally {
    if (!had) delete g.window;
  }
  expect(text(out)).toContain("Board");
  expect(out).not.toContain('aria-label="Breadcrumb"');
  // "All factories" lives in the sidebar now; the main column (where the breadcrumb sat) has none.
  const main = out.slice(out.indexOf("<main"));
  expect(main).not.toContain("All factories");
  expect(out.match(/All factories/g)?.length).toBe(1);
});
