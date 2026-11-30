import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { BOARD_CARD_LIMIT, BoardView, boardHash, stageFromHash, toggleStage, visibleCards } from "./Board";
import { STAGE_META } from "./Overview";
import { boardColumns } from "@/board";
import { EMPTY, FULL } from "./overview.fixtures";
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

const columnHtml = (out: string, id: string) => out.match(new RegExp(`<section[^>]*data-board-column="${id}"[\\s\\S]*?</section>`))?.[0] ?? "";
const railIds = (out: string) => [...out.matchAll(/data-board-rail="([a-z]+)"/g)].map((m) => m[1]);
const columnIds = (out: string) => [...out.matchAll(/data-board-column="([a-z]+)"/g)].map((m) => m[1]);
const cardsOf = (colHtml: string) => [...colHtml.matchAll(/<li[^>]*data-board-card[^>]*>[\s\S]*?<\/li>/g)].map((m) => m[0]);
const actionsCtx = { call: async () => ({}), factory: "f", onDone: () => {} };
const noStage = (id: string): Overview => ({ ...FULL, off_path: FULL.off_path.map((b) => ({ ...b, items: b.items.map((i) => (i.id === id ? { ...i, stage: undefined } : i)) })) });

test("title Board and the attention sub-line (AC-7)", () => {
  const out = html(<BoardView data={FULL} stages={[]} />);
  expect(out).toContain(">Board<");
  expect(out).not.toContain(">Pipeline<");
  expect(text(out)).toContain("17 in flight · 5 need attention");
  const one: Overview = { ...FULL, metrics: { ...FULL.metrics, in_flight: 1 }, off_path: FULL.off_path.map((b) => (b.id === "needs_you" ? { ...b, count: 1 } : { ...b, count: 0 })) };
  expect(text(html(<BoardView data={one} stages={[]} />))).toContain("1 in flight · 1 needs attention");
  expect(text(html(<BoardView data={EMPTY} stages={[]} />))).toContain("0 in flight · 0 need attention");
});

test("six columns in STAGE_IDS order with the stage label, sub-line and count from boardColumns (AC-5)", () => {
  const out = html(<BoardView data={FULL} stages={[]} />);
  expect(columnIds(out)).toEqual([...STAGE_IDS]);
  const counts = boardColumns(FULL).columns.map((c) => c.count);
  STAGE_IDS.forEach((id, i) => {
    const col = text(columnHtml(out, id));
    expect(col).toContain(STAGE_META[id].label);
    expect(col).toContain(STAGE_META[id].sub);
    expect(col).toContain(String(counts[i]));
  });
  expect(out).not.toContain("Filter by stage");
  expect(out).not.toContain('aria-pressed="true"');
});

test("no selection expands all six columns", () => {
  const out = html(<BoardView data={FULL} stages={[]} onStages={() => {}} />);
  expect(columnIds(out).length).toBe(6);
  expect(railIds(out)).toEqual([]);
});

test("collapsed columns render as rails, expanded as columns, in STAGE_IDS order", () => {
  const out = html(<BoardView data={FULL} stages={["building", "queued"]} onStages={() => {}} />);
  expect(columnIds(out)).toEqual(["queued", "building"]);
  expect(railIds(out)).toEqual(["planning", "verifying", "passed", "released"]);
  const rail = out.match(/<[a-z]+[^>]*data-board-rail="passed"[\s\S]*?<\/(?:section|aside)>/)![0];
  expect(text(rail)).toContain("Passed");
  expect(text(rail)).toContain("7");
  expect(rail).toContain('aria-label="Expand Passed"');
});

test("collapse and expand buttons are labelled; the last expanded column cannot collapse", () => {
  const out = html(<BoardView data={FULL} stages={["queued", "building"]} onStages={() => {}} />);
  expect(out).toContain('aria-label="Collapse Queued"');
  expect(out).toContain('aria-label="Expand Planning"');
  expect(html(<BoardView data={FULL} stages={[]} onStages={() => {}} />)).toContain('aria-label="Collapse Released (7d)"');
  expect(html(<BoardView data={FULL} stages={["queued"]} onStages={() => {}} />)).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Collapse Queued"|<button[^>]*aria-label="Collapse Queued"[^>]*disabled=""/);
  // Collapse over "none selected" means all six are expanded: toggleStage over that set leaves five.
  expect(toggleStage([...STAGE_IDS], "queued")).toEqual(["planning", "building", "verifying", "passed", "released"]);
});

test("cards: flagged first with a badge; one open button per card with id board-row-<type>-<id> (AC-8)", () => {
  const out = html(<BoardView data={FULL} stages={[]} actions={actionsCtx} onOpen={() => {}} onInbox={() => {}} />);
  const passed = columnHtml(out, "passed");
  expect([...passed.matchAll(/id="(board-row-[^"]+)"/g)].map((m) => m[1])).toEqual(["board-row-task-self.t101", "board-row-task-self.t102", "board-row-task-self.t105"]);
  expect(text(cardsOf(passed)[0])).toContain("Needs you");
  const verifying = cardsOf(columnHtml(out, "verifying"));
  expect(verifying[0]).toContain("self.t98");
  expect(text(verifying[0])).toContain("Retrying");
  const all = cardsOf(out);
  expect(all.length).toBe(16);
  for (const c of all) expect((c.match(/id="board-row-/g) ?? []).length).toBe(1);
});

test("without onOpen a card has no open button", () => {
  const out = html(<BoardView data={FULL} stages={[]} actions={actionsCtx} />);
  expect(out).not.toContain('id="board-row-');
  expect(text(columnHtml(out, "queued"))).toContain("Sidecar health check");
});

test("card body: mono id, title clamp, status text; the plan chip is its own button", () => {
  const out = html(<BoardView data={FULL} stages={[]} onOpen={() => {}} />);
  const card = cardsOf(columnHtml(out, "queued"))[0];
  expect(card).toContain("font-mono");
  expect(text(card)).toContain("self.t110");
  expect(text(card)).toContain("Sidecar health check");
  expect(text(card)).toContain("Queued");
  expect(card).toContain("line-clamp-2");
  expect(card).toContain("data-plan-chip");
  expect(card.match(/<button/g)!.length).toBe(2);
});

test("decision badges and the Release button land on the right cards (AC-7)", () => {
  const out = html(<BoardView data={FULL} stages={[]} actions={actionsCtx} onOpen={() => {}} />);
  const cardOf = (col: string, id: string) => cardsOf(columnHtml(out, col)).find((c) => c.includes(`id="board-row-`) && c.includes(`-${id}"`))!;
  expect(text(cardOf("planning", "billing"))).toContain("Approve plan");
  expect(text(cardOf("passed", "self.t102"))).toContain("Approve effect");
  expect(text(cardOf("passed", "self.t105"))).toContain("Ready to release");
  expect(cardOf("passed", "self.t105")).toMatch(/<button[^>]*>(?:<span[^>]*>)?Release/);
  expect(text(cardOf("passed", "self.t102"))).not.toMatch(/Ready to release|Approve plan/);
  expect(text(cardOf("planning", "desktop-logs"))).not.toContain("Approve plan");
});

test("evidence badges on Passed cards, shortened wording", () => {
  const passed = text(columnHtml(html(<BoardView data={FULL} stages={[]} onOpen={() => {}} />), "passed"));
  expect(passed).toContain("Gates passed");
  expect(passed).toContain("Merges cleanly");
  expect(passed).toContain("Merge not checked");
  expect(passed).toContain("Overlaps 1");
  expect(passed).not.toContain("Conflicts");
});

test("⋯ menu only when the card has actions; Release is not duplicated inside it", () => {
  const out = html(<BoardView data={FULL} stages={[]} actions={actionsCtx} onOpen={() => {}} />);
  expect(out).toContain('aria-label="Actions for self.t101"');
  expect(out).toContain('aria-label="Actions for self.t98"');
  expect(out).not.toContain('aria-label="Actions for self.t104"'); // released: no actions
  expect(out).not.toContain('aria-label="Actions for billing"');
  expect(html(<BoardView data={FULL} stages={[]} onOpen={() => {}} />)).not.toContain("Actions for");
});

test("'Showing N of M' when the column count exceeds its cards", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `self.t${i}`, kind: "task", title: `T${i}`, status: "queued", since: null }));
  const big: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 25, task_count: 25, items } : s)) };
  expect(text(columnHtml(html(<BoardView data={big} stages={[]} />), "queued"))).toContain("Showing 20 of 25");
  expect(text(columnHtml(html(<BoardView data={FULL} stages={[]} />), "building"))).not.toContain("Showing");
});

test("'more in Inbox' is absent for FULL and reads '1 more in Inbox' when a flagged task has no stage (AC-9)", () => {
  expect(text(html(<BoardView data={FULL} stages={[]} onInbox={() => {}} />))).not.toContain("more in Inbox");
  expect(text(html(<BoardView data={noStage("self.t98")} stages={[]} onInbox={() => {}} />))).toContain("1 more in Inbox");
  expect(html(<BoardView data={noStage("self.t98")} stages={[]} />)).not.toContain("more in Inbox");
});

test("Show cancelled is a toggle, off by default", () => {
  const out = html(<BoardView data={FULL} stages={[]} />);
  expect(out).toMatch(/aria-pressed="false"[^>]*>[\s\S]*?Show cancelled/);
  expect(columnIds(out)).not.toContain("cancelled");
});

test("empty columns say so; loading shows skeleton columns; post-ask error keeps its copy", () => {
  expect(html(<BoardView data={EMPTY} stages={[]} />).match(/Nothing in this stage/g)?.length).toBe(6);
  const loading = html(<BoardView loading stages={[]} />);
  expect(loading).toContain('aria-busy="true"');
  expect(loading).toContain("data-skeleton");
  expect(text(html(<BoardView stages={[]} awaitingPostAsk error={{ code: "E", message: "m" }} onRetry={() => {}} />))).toContain("Couldn't load the board.");
  expect(text(html(<BoardView stages={[]} error={{ code: "E_X", message: "m" }} />))).toContain("Couldn't read the factory. E_X");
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

test("board screen has no breadcrumb: no 'All factories' link or factory switcher above the title", async () => {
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

test("AC-4: visibleCards caps at BOARD_CARD_LIMIT unless showAll", () => {
  expect(BOARD_CARD_LIMIT).toBe(50);
  const xs = Array.from({ length: 60 }, (_, i) => i);
  expect(visibleCards(xs, false)).toEqual(xs.slice(0, 50));
  expect(visibleCards(xs, true)).toEqual(xs);
  expect(visibleCards(xs.slice(0, 10), false)).toEqual(xs.slice(0, 10));
});

test("AC-5: a 121-card column renders 50 cards, the flagged card first, 'Show 121' and 'Showing 50 of 121'", () => {
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `self.q${i}`, kind: "task", title: `Q${i}`, status: "queued", since: null }));
  const flagged = { id: "self.flagq", kind: "task", title: "Flagged", status: "failed", since: null, stage: "queued" as const };
  const big: Overview = {
    ...FULL,
    stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 120, task_count: 120, items } : s)),
    off_path: FULL.off_path.map((b) => (b.id === "blocked" ? { ...b, count: b.count + 1, task_count: b.task_count + 1, items: [...b.items, flagged] } : b)),
  };
  const q = boardColumns(big).columns.find((c) => c.id === "queued")!;
  expect(q.cards[0].item.id).toBe("self.flagq");
  expect(q.cards[0].flag).toBe("blocked");
  expect(q.cards.length).toBe(121);
  const col = columnHtml(html(<BoardView data={big} stages={[]} />), "queued");
  const cards = cardsOf(col);
  expect(cards.length).toBe(BOARD_CARD_LIMIT);
  expect(cards[0]).toContain("self.flagq");
  expect(text(col)).toContain("Show 121");
  expect(text(col)).toContain("Showing 50 of 121");
  expect(text(columnHtml(html(<BoardView data={FULL} stages={[]} />), "queued"))).not.toMatch(/Show \d/);
});
