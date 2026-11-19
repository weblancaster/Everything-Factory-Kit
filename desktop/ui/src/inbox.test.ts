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
