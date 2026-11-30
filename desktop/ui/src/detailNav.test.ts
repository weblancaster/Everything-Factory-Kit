import { describe, expect, test } from "bun:test";
import { FULL } from "./screens/overview.fixtures";
import type { Overview } from "./overview";
import { backLabel, backTarget, boardSequence, inboxSequence, itemTitle, neighbours, pageTargetOf, pagerKey, pendingDecisionFor, planRevising, planSequence, rowDomId, rowTarget, sequenceFor, type SeqEntry } from "./detailNav";

const ids = (l: SeqEntry[]) => l.map((e) => `${e.type}:${e.id}`);
const t = (id: string): SeqEntry => ({ type: "task", id, title: id });
const L = [t("a"), t("b"), t("c")];
const cur = (id: string) => ({ type: "task" as const, id });
const K = { typing: false, dialogOpen: false, mod: false };
const row = (id: string, kind: string, extra: Record<string, string> = {}) => ({ id, kind, title: "", status: "", since: null, ...extra });

describe("sequences", () => {
  test("board: selected stages in STAGE_IDS order, flagged cards first in their column, payload order after, tasks and plans only", () => {
    expect(ids(boardSequence(FULL, ["building", "queued"]))).toEqual(["task:self.t110", "task:self.t111", "task:self.t97", "task:self.t104b", "task:self.t107", "task:self.t99"]);
    expect(ids(boardSequence(FULL, ["planning"]))).toEqual(["plan:desktop-logs", "plan:billing", "task:ops.review"]);
    const all = ids(boardSequence(FULL, []));
    expect(all.length).toBe(16);
    expect(all[0]).toBe("plan:desktop-logs");
    expect(all.indexOf("task:self.t101")).toBe(12);
    expect(all[15]).toBe("task:self.t104");
    expect(boardSequence(FULL, ["building"])[0].title).toBe("Design tokens");
  });
  test("board: flagged cards are part of the walk (AC-6)", () => {
    expect(ids(boardSequence(FULL, ["passed"]))[0]).toBe("task:self.t101");
    expect(ids(boardSequence(FULL, ["verifying"]))).toEqual(["task:self.t98", "task:self.t103b", "task:self.t106"]);
    expect(ids(boardSequence(FULL, ["passed"]))).toEqual(["task:self.t101", "task:self.t102", "task:self.t105"]);
  });
  test("inbox: every Needs-you decision, in payload order, as the page it opens", () => {
    expect(ids(inboxSequence(FULL))).toEqual(["task:self.t101", "plan:billing", "decision:eff-9", "task:self.t105"]);
    expect(inboxSequence(FULL)[2].title).toBe("Merge PR #339");
  });
  test("rowTarget and rowDomId", () => {
    expect(rowTarget(row("plan:x", "plan"))).toEqual({ type: "plan", id: "x" });
    expect(rowTarget(row("self.t1", "task"))).toEqual({ type: "task", id: "self.t1" });
    expect(rowTarget(row("eff-9", "effect"))).toBeNull();
    expect(rowDomId({ type: "task", id: "self.t110" })).toBe("board-row-task-self.t110");
  });
  test("plan: task_list as full ids; with states, only tasks already on the board", () => {
    expect(ids(planSequence("self", [{ id: "t100" }, { id: "t101" }]))).toEqual(["task:self.t100", "task:self.t101"]);
    expect(ids(planSequence("self", [{ id: "t100" }, { id: "t101" }], { t101: "queued" }))).toEqual(["task:self.t101"]);
    expect(planSequence("self", undefined)).toEqual([]);
  });
  test("sequenceFor: null while its data is missing; none is an empty list", () => {
    expect(sequenceFor({ list: "board", stages: [] }, undefined, null)).toBeNull();
    expect(sequenceFor({ list: "inbox" }, undefined, null)).toBeNull();
    expect(ids(sequenceFor({ list: "inbox" }, FULL, null)!)).toEqual(ids(inboxSequence(FULL)));
    expect(sequenceFor({ list: "plan", planId: "self" }, FULL, { id: "other", task_list: [{ id: "t1" }] })).toBeNull();
    expect(ids(sequenceFor({ list: "plan", planId: "self" }, FULL, { id: "self", task_list: [{ id: "t1" }, { id: "t2" }], tasks: { t1: "claimed" } })!)).toEqual(["task:self.t1"]);
    expect(sequenceFor({ list: "none" }, FULL, null)).toEqual([]);
  });
});

describe("neighbours", () => {
  test("middle, first, last; ends do not wrap", () => {
    const m = neighbours(L, [], cur("b"));
    expect([m.index, m.prev?.id, m.next?.id, m.moved]).toEqual([1, "a", "c", false]);
    const f = neighbours(L, [], cur("a"));
    expect([f.index, f.prev, f.next?.id]).toEqual([0, null, "b"]);
    const l = neighbours(L, [], cur("c"));
    expect([l.index, l.prev?.id, l.next]).toEqual([2, "b", null]);
  });
  test("a plan and a task with the same id are different entries", () => {
    expect(neighbours([{ type: "plan", id: "a", title: "a" }, t("a")], [], cur("a")).index).toBe(1);
  });
  test("left the live list: the last list keeps Previous / Next and moved is true", () => {
    const n = neighbours([t("a"), t("c")], L, cur("b"));
    expect([n.index, n.prev?.id, n.next?.id, n.moved]).toEqual([1, "a", "c", true]);
    expect(n.list).toBe(L);
  });
  test("live list loading (null): the last list is used and moved is false", () => {
    const n = neighbours(null, L, cur("c"));
    expect([n.index, n.prev?.id, n.next, n.moved]).toEqual([2, "b", null, false]);
  });
  test("in neither list: no position and no neighbours", () => {
    const n = neighbours(L, [], cur("zz"));
    expect([n.index, n.prev, n.next, n.moved]).toEqual([-1, null, null, true]);
    expect(neighbours(null, [], cur("zz")).moved).toBe(false);
  });
});

describe("keys and back", () => {
  test("pagerKey: j next, k previous, Escape back; nothing while typing, with a modifier or a dialog open", () => {
    expect([pagerKey("j", K), pagerKey("k", K), pagerKey("Escape", K), pagerKey("x", K)]).toEqual(["next", "prev", "back", null]);
    expect(pagerKey("j", { ...K, typing: true })).toBeNull();
    expect(pagerKey("j", { ...K, mod: true })).toBeNull();
    expect(pagerKey("Escape", { ...K, dialogOpen: true })).toBeNull();
  });
  test("backTarget: a list goes to its hash whatever the history; no list uses history, else the inbox", () => {
    for (const n of [1, 5]) {
      expect(backTarget({ list: "board", stages: ["queued"] }, "a", n)).toEqual({ kind: "hash", hash: "#f/a/board?stage=queued" });
      expect(backTarget({ list: "plan", planId: "self" }, "a", n)).toEqual({ kind: "hash", hash: "#f/a/plan/self" });
      expect(backTarget({ list: "inbox" }, "a", n)).toEqual({ kind: "hash", hash: "#f/a/inbox" });
    }
    expect(backTarget({ list: "none" }, "a", 2)).toEqual({ kind: "history" });
    expect(backTarget({ list: "none" }, "a", 1)).toEqual({ kind: "hash", hash: "#f/a/inbox" });
    expect([backLabel({ list: "board", stages: [] }), backLabel({ list: "plan", planId: "p" }), backLabel({ list: "inbox" }), backLabel({ list: "none" })]).toEqual(["Back to Pipeline", "Back to plan", "Back to Inbox", "Back"]);
  });
});

describe("page facts from the overview", () => {
  test("pageTargetOf: task kinds → task page, plan kinds → plan page, the rest → decision page", () => {
    expect(pageTargetOf(row("self.t101", "task"))).toEqual({ type: "task", id: "self.t101" });
    expect(pageTargetOf(row("release:self.t105", "release"))).toEqual({ type: "task", id: "self.t105" });
    expect(pageTargetOf(row("review-stuck:billing", "plan-stuck", { task_id: "billing.plan-review" }))).toEqual({ type: "task", id: "billing.plan-review" });
    expect(pageTargetOf(row("review-stuck:billing", "plan-stuck"))).toEqual({ type: "decision", id: "review-stuck:billing" });
    expect(pageTargetOf(row("plan:billing", "plan"))).toEqual({ type: "plan", id: "billing" });
    expect(pageTargetOf(row("plan-blocked:billing", "plan-blocked"))).toEqual({ type: "plan", id: "billing" });
    for (const k of ["effect", "config", "killswitch", "improve"]) expect(pageTargetOf(row("x1", k))).toEqual({ type: "decision", id: "x1" });
  });
  test("pendingDecisionFor: the Needs-you decision about a page, else null", () => {
    expect(pendingDecisionFor(FULL, { type: "task", id: "self.t101" })?.id).toBe("self.t101");
    expect(pendingDecisionFor(FULL, { type: "task", id: "self.t105" })?.id).toBe("release:self.t105");
    expect(pendingDecisionFor(FULL, { type: "plan", id: "billing" })?.id).toBe("plan:billing");
    expect(pendingDecisionFor(FULL, { type: "decision", id: "eff-9" })?.id).toBe("eff-9");
    expect(pendingDecisionFor(FULL, { type: "task", id: "self.t110" })).toBeNull();
    expect(pendingDecisionFor(FULL, { type: "plan", id: "self" })).toBeNull();
    expect(pendingDecisionFor(undefined, { type: "plan", id: "billing" })).toBeNull();
    const stuck: Overview = { ...FULL, off_path: FULL.off_path.map((b) => (b.id === "needs_you" ? { ...b, items: [{ ...row("review-stuck:b", "plan-stuck", { task_id: "b.plan-review" }), status: "NO_RESULT" }] } : b)) };
    expect(pendingDecisionFor(stuck, { type: "task", id: "b.plan-review" })?.id).toBe("review-stuck:b");
  });
  test("itemTitle: stage rows, then off-path rows, then recent; else the id", () => {
    expect(itemTitle(FULL, "self.t110")).toBe("Sidecar health check");
    expect(itemTitle(FULL, "self.t101")).toBe("feat(cli): factories --json for desktop");
    expect(itemTitle(FULL, "nope")).toBe("nope");
    expect(itemTitle(undefined, "self.t110")).toBe("self.t110");
  });
  test("planRevising", () => {
    expect(planRevising(FULL, "self")).toBe(false);
    expect(planRevising({ ...FULL, plans: { x: { title: "X", status: "revising" } } }, "x")).toBe(true);
    const blocked: Overview = { ...FULL, off_path: FULL.off_path.map((b) => (b.id === "needs_you" ? { ...b, items: [{ ...row("plan-blocked:y", "plan-blocked"), status: "revising" }] } : b)) };
    expect(planRevising(blocked, "y")).toBe(true);
  });
});
