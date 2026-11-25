import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { PlanProgress } from "./PlanProgress";
import { PREVIEW_PLANNER, previewPlanLive } from "./plan.fixtures";
import { taskLiveOf } from "../task/useTaskLive";
import { staticPlanLive } from "./usePlanLive";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

test("reviewing: the drafted plan, then the reviewer's own steps nested and live", () => {
  const t = text(html(<PlanProgress live={previewPlanLive("planreviewing")} />));
  expect(t).toContain("1 of 4 steps");
  expect(t).toContain("Drafted the plan 6m 30s");
  expect(t).toContain("Reviewing 21m 00s");
  expect(t).toContain("Reviewing the plan 21m 00s");
  expect(t).toContain("Worker log · live");
  expect(t).toContain("Your approval");
});

test("waiting: review passed and the approval waits on you, with how long", () => {
  const out = html(<PlanProgress live={previewPlanLive("planwaiting")} />);
  expect(out).toContain('<p aria-live="polite" class="sr-only">Waiting for your approval</p>');
  const t = text(out);
  expect(t).toContain("Review passed 0 blockers · 2 notes");
  expect(t).toContain("Waiting for your approval for 15m 40s");
});

test("running: the queue lists what is left; rows open the task when wired", () => {
  const live = previewPlanLive("planrunning");
  const ro = html(<PlanProgress live={live} />);
  expect(text(ro)).toContain("1 task needs you 0 of 3 released");
  expect(text(ro)).toContain("Left · 3");
  expect(ro).not.toMatch(/<button[^>]*title="self.t101"/);
  const wired = html(<PlanProgress live={live} onOpenTask={() => {}} />);
  expect(wired).toMatch(/<button[^>]*title="self.t101"/);
});

test("a plan still drafting (PLAN_NOT_FOUND) shows the planner; other errors show the error", () => {
  const drafting = staticPlanLive("x", { status: "error", error: { code: "PLAN_NOT_FOUND", message: "no plan" } }, PREVIEW_PLANNER("claimed"), null);
  expect(text(html(<PlanProgress live={drafting} />))).toContain("Drafting the plan");
  const broken = staticPlanLive("x", { status: "error", error: { code: "EFK_FAILED", message: "boom" } }, null, null);
  expect(text(html(<PlanProgress live={broken} />))).toContain("EFK_FAILED");
});

test("a planner read that fails (not TASK_NOT_FOUND) shows its error, open, before the plan exists", () => {
  const live = { ...staticPlanLive("x", { status: "error", error: { code: "PLAN_NOT_FOUND", message: "no plan" } }, null, null), planner: taskLiveOf({ status: "error", error: { code: "EFK_FAILED", message: "sidecar down" } }) };
  const out = html(<PlanProgress live={live} />);
  expect(text(out)).toContain("EFK_FAILED");
  expect(out).toMatch(/data-step="draft"[^>]*data-state="open"|data-state="open"[^>]*data-step="draft"/);
});

