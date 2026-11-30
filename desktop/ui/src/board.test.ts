import { describe, expect, test } from "bun:test";
import { boardColumns } from "./board";
import { EMPTY, FULL, LEGACY } from "./screens/overview.fixtures";
import { STAGE_IDS, type Overview } from "./overview";

const col = (cols: ReturnType<typeof boardColumns>["columns"], id: string) => cols.find((c) => c.id === id)!;
const withoutStage = (id: string): Overview => ({
  ...FULL,
  off_path: FULL.off_path.map((b) => ({ ...b, items: b.items.map((i) => (i.id === id ? { ...i, stage: undefined } : i)) })),
});

describe("boardColumns", () => {
  const { columns, inbox } = boardColumns(FULL);

  test("six columns in STAGE_IDS order; count = bucket count + flagged cards; cards listed", () => {
    expect(columns.map((c) => c.id)).toEqual([...STAGE_IDS]);
    expect(columns.map((c) => c.count)).toEqual([4, 6, 3, 3, 7, 15]);
    expect(columns.map((c) => c.cards.length)).toEqual([3, 3, 3, 3, 3, 1]);
  });

  test("flagged cards come first in their stage column, with their flag", () => {
    const passed = col(columns, "passed").cards;
    expect([passed[0].item.id, passed[0].flag, passed[0].stage]).toEqual(["self.t101", "needs_you", "passed"]);
    expect(passed.slice(1).map((c) => c.flag)).toEqual([null, null]);
    const verifying = col(columns, "verifying").cards;
    expect([verifying[0].item.id, verifying[0].flag]).toEqual(["self.t98", "retrying"]);
  });

  test("decisions attach to their target's card", () => {
    const cards = columns.flatMap((c) => c.cards);
    const decisionsOf = (id: string) => cards.find((c) => c.item.id === id)?.decisions.map((d) => d.id);
    expect(decisionsOf("billing")).toEqual(["plan:billing"]);
    expect(decisionsOf("self.t102")).toEqual(["eff-9"]);
    expect(decisionsOf("self.t105")).toEqual(["release:self.t105"]);
    expect(cards.flatMap((c) => c.decisions).length).toBe(3);
  });

  test("card targets: tasks and plans open their page", () => {
    const cards = columns.flatMap((c) => c.cards);
    expect(cards.find((c) => c.item.id === "billing")?.target).toEqual({ type: "plan", id: "billing" });
    expect(cards.find((c) => c.item.id === "self.t101")?.target).toEqual({ type: "task", id: "self.t101" });
  });

  test("every decision has a card: inbox is empty", () => {
    expect(inbox).toEqual([]);
  });
});

describe("boardColumns without stage (older efk)", () => {
  test("a flagged task without stage goes to the inbox; the column count drops its flag", () => {
    const { columns, inbox } = boardColumns(withoutStage("self.t98"));
    expect(inbox.map((i) => i.id)).toEqual(["self.t98"]);
    expect(col(columns, "verifying").count).toBe(2);
    expect(col(columns, "verifying").cards.map((c) => c.item.id)).toEqual(["self.t103b", "self.t106"]);
  });

  test("LEGACY (no stage, no task_id): flagged tasks and the effect go to the inbox, in payload order", () => {
    const { columns, inbox } = boardColumns(LEGACY);
    expect(inbox.map((i) => i.id)).toEqual(["self.t101", "eff-9", "self.t98"]);
    expect(columns.map((c) => c.count)).toEqual([4, 6, 3, 2, 6, 15]);
  });
});

describe("boardColumns decision routing", () => {
  const needs = (items: Overview["off_path"][number]["items"]): Overview => ({ ...FULL, off_path: FULL.off_path.map((b) => (b.id === "needs_you" ? { ...b, items } : b)) });
  const row = (id: string, kind: string, extra: Record<string, string> = {}) => ({ id, kind, title: id, status: "approval", since: null, ...extra });

  test("plan-blocked and review-stuck badge the plan's Planning card", () => {
    const { columns, inbox } = boardColumns(needs([row("plan-blocked:billing", "plan-blocked"), row("review-stuck:desktop-logs", "plan-stuck", { task_id: "desktop-logs.plan-review", plan_id: "desktop-logs" })]));
    const planning = col(columns, "planning").cards;
    expect(planning.find((c) => c.item.id === "billing")?.decisions.map((d) => d.id)).toEqual(["plan-blocked:billing"]);
    expect(planning.find((c) => c.item.id === "desktop-logs")?.decisions.map((d) => d.id)).toEqual(["review-stuck:desktop-logs"]);
    expect(inbox).toEqual([]);
  });

  test("improve, config, killswitch, an effect without task_id, an effect whose task is not shown, and a plan with no card go to the inbox", () => {
    const { inbox } = boardColumns(needs([
      row("cand-1", "improve"), row("config", "config"), row("killswitch", "killswitch"), row("eff-1", "effect"),
      row("eff-2", "effect", { task_id: "nope.t1" }), row("plan:ghost", "plan"), row("release:ghost.t1", "release"),
    ]));
    expect(inbox.map((i) => i.id)).toEqual(["cand-1", "config", "killswitch", "eff-1", "eff-2", "plan:ghost", "release:ghost.t1"]);
  });

  test("unknown kinds are dropped, as in the Inbox", () => {
    expect(boardColumns(needs([row("x", "mystery")])).inbox).toEqual([]);
  });
});

test("EMPTY: six empty columns, empty inbox", () => {
  const { columns, inbox } = boardColumns(EMPTY);
  expect(columns.map((c) => [c.id, c.count, c.cards.length])).toEqual(STAGE_IDS.map((id) => [id, 0, 0]));
  expect(inbox).toEqual([]);
});
