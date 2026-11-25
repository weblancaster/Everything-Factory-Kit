import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { InboxPanel } from "./InboxPanel";
import { FULL } from "./overview.fixtures";
import { previewPlanLive } from "./plan/plan.fixtures";
import { previewTaskLive } from "./task/task.fixtures";

const noop = () => {};
const panel = (stack: { type: "decision" | "task" | "plan"; id: string }[]) =>
  html(<InboxPanel data={FULL} now={new Date("2026-11-17T20:30:00Z")} stack={stack} decision={null} details={{ kind: "item" }} actions={{ busy: false }}
    planLive={previewPlanLive("planrunning")} taskLive={previewTaskLive("taskbuilding")} onClose={noop} onBack={noop} onOpenPlan={noop} onOpenTask={noop} onOpenDecision={noop} />);

test("a plan entry shows the plan's progress above its details, with queue rows that open tasks", () => {
  const out = panel([{ type: "plan", id: "self" }]);
  expect(out).toContain('aria-label="Plan progress"');
  expect(out.indexOf('aria-label="Plan progress"')).toBeLessThan(out.indexOf('aria-label="Context"'));
  expect(out).toMatch(/<button[^>]*title="self.t101"/);
});

test("a task entry opened from a plan shows the task view and Back to plan", () => {
  const out = panel([{ type: "plan", id: "self" }, { type: "task", id: "self.t101" }]);
  expect(out).toContain("Task self.t101");
  expect(out).toContain('aria-label="Progress"');
  expect(out).toContain(">Back to plan<");
});
