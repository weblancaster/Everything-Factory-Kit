process.env.TZ = "America/Los_Angeles";
import { expect, test } from "bun:test";
import { FULL, EMPTY } from "./screens/overview.fixtures";
import { KIND_META, decisionKind, decisions, needsYouCount } from "./inbox";

test("decisions keep payload order and map to kind badges (AC-7)", () => {
  const d = decisions(FULL);
  expect(d.map((i) => i.id)).toEqual(FULL.off_path.find((b) => b.id === "needs_you")!.items.map((i) => i.id));
  expect(d.map((i) => KIND_META[decisionKind(i)!].label)).toEqual(["Blocked", "Approve plan", "Effect"]);
  expect(needsYouCount(FULL)).toBe(3);
  expect(decisions(EMPTY)).toEqual([]);
});
test("every kind has a badge label (AC-7)", () => {
  const k = (kind: string) => KIND_META[decisionKind({ id: "x", kind, title: "x", status: "x", since: null })!].label;
  expect(["task", "plan", "plan-blocked", "effect", "config", "killswitch", "improve"].map(k)).toEqual(["Blocked", "Approve plan", "Plan blocked", "Effect", "Config", "Killswitch", "Improve"]);
});
test("unknown kinds are dropped", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "needs_you")!.items.push({ id: "z", kind: "mystery", title: "z", status: "x", since: null });
  expect(decisions(ov).some((i) => i.id === "z")).toBe(false);
});

import { keepDecision, nextDecision, isTypingTarget } from "./inbox";
const items = decisions(FULL); // ids: self.t101, plan:billing, eff-9
test("selection survives refetch, else first (AC-8)", () => {
  expect(keepDecision(items, "plan:billing")).toBe("plan:billing");
  expect(keepDecision(items, "gone")).toBe("self.t101");
  expect(keepDecision(items, null)).toBe("self.t101");
  expect(keepDecision([], "x")).toBe(null);
});
test("j/k clamp (AC-16)", () => {
  expect(nextDecision(items, "self.t101", "j")).toBe("plan:billing");
  expect(nextDecision(items, "eff-9", "j")).toBe("eff-9");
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
