import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { BoardView, boardHash, stageFromHash } from "./Board";
import { OverviewView, STAGE_META } from "./Overview";
import { FULL } from "./overview.fixtures";
import { STAGE_IDS, type Overview } from "@/overview";
import { routeFor } from "../App";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("every stage is a keyboard-reachable tab named '{label}, {count} items'; the selected panel opens the board (AC-14)", () => {
  const out = html(<OverviewView data={FULL} onSelectStage={() => {}} selected="queued" />);
  for (const s of FULL.stages) {
    expect(out).toMatch(new RegExp(`role="tab"[^>]*aria-label="${STAGE_META[s.id].label.replace(/[()]/g, "\\$&")}, ${s.count} items"`));
  }
  expect(out.match(/role="tab"/g)?.length).toBe(6);
  expect(out.match(/tabindex="-1"/g)?.length).toBe(5);
  expect(out).toContain(">Open board</button>");
});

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
    const out = html(<BoardView data={FULL} stage={s.id} onBack={() => {}} />);
    const t = text(out);
    expect(t).toContain(STAGE_META[s.id].label);
    expect((out.match(/<ul data-board-items[\s\S]*?<\/ul>/)?.[0].match(/<li /g)?.length ?? 0)).toBe(s.items.length);
    for (const it of s.items) expect(t).toContain(it.title || it.id);
    expect(t).toContain(`${s.count} items`);
  }
  expect(text(html(<BoardView data={FULL} stage="queued" onBack={() => {}} />))).toContain("Back to overview");
});

test("'Showing 20 of N' only when N > items", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `self.t${i}`, kind: "task", title: `T${i}`, status: "queued", since: null }));
  const big: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 25, task_count: 25, items } : s)) };
  expect(text(html(<BoardView data={big} stage="queued" onBack={() => {}} />))).toContain("Showing 20 of 25");
  expect(text(html(<BoardView data={FULL} stage="building" onBack={() => {}} />))).not.toContain("Showing");
});

test("empty stage, loading, unknown stage", () => {
  const z: Overview = { ...FULL, stages: FULL.stages.map((s) => (s.id === "passed" ? { ...s, count: 0, task_count: 0, items: [] } : s)) };
  expect(text(html(<BoardView data={z} stage="passed" onBack={() => {}} />))).toContain("Nothing in this stage");
  expect(html(<BoardView loading stage="queued" onBack={() => {}} />)).toContain('aria-busy="true"');
  expect(text(html(<BoardView data={FULL} stage={null} onBack={() => {}} />))).toContain("Unknown stage");
});

test("owner feedback: running board items show aria-hidden spinner + status text", () => {
  for (const stage of ["building", "verifying"] as const) {
    const out = html(<BoardView data={FULL} stage={stage} onBack={() => {}} />);
    const list = out.match(/<ul data-board-items[\s\S]*?<\/ul>/)![0];
    const n = FULL.stages.find((s) => s.id === stage)!.items.length;
    expect(list.match(/animate-spin motion-reduce:animate-pulse/g)?.length).toBe(n);
    expect(list).not.toContain('role="status"');
    expect(text(list)).toContain(stage === "building" ? "Building" : "Verifying");
  }
  expect(html(<BoardView data={FULL} stage="queued" onBack={() => {}} />)).not.toContain("animate-spin");
});
