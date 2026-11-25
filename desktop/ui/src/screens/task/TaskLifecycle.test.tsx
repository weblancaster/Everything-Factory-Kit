import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import type { ActionError } from "@/actions";
import { TaskLifecycle } from "./TaskLifecycle";
import { PREVIEW_TASK_STATES, previewTaskLive } from "./task.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const view = (state: string) => {
  const live = previewTaskLive(state)!;
  if (live.show.status !== "ready") throw new Error(`fixture ${state} is not ready`);
  return html(<TaskLifecycle t={live.show.data} live={live} />);
};
/** Titles of the steps whose content is open (rendered), in order. */
const open = (out: string) => [...out.matchAll(/aria-expanded="true"[^>]*>[\s\S]*?data-slot="trace-title"[^>]*>([^<]+)</g)].map((m) => m[1]);

test("every task preview state renders its step titles and count", () => {
  const want: Record<string, [string, string[]]> = {
    taskqueued: ["0 of 4 steps", ["Waiting on dependencies", "Build", "Verify", "Release"]],
    taskbuilding: ["1 of 4 steps", ["Picked up", "Building", "Verify", "Release"]],
    taskverifying: ["2 of 4 steps", ["Picked up", "Built", "Running gates", "Release"]],
    taskfailed: ["2 of 4 steps", ["Picked up", "Built", "Gates failed", "Release"]],
    taskretry: ["1 of 4 steps", ["Picked up", "Building", "Verify", "Release"]],
    taskpassed: ["3 of 4 steps", ["Picked up", "Built", "Gates passed", "Ready to release"]],
    taskreleased: ["4 of 4 steps", ["Picked up", "Built", "Gates passed", "Released"]],
  };
  expect(PREVIEW_TASK_STATES.sort()).toEqual(Object.keys(want).sort());
  for (const [state, [count, titles]] of Object.entries(want)) {
    const out = view(state);
    expect(text(out)).toContain(count);
    const got = [...out.matchAll(/data-slot="trace-title"[^>]*>([^<]+)</g)].map((m) => m[1]).filter((t) => titles.includes(t));
    expect(got.slice(0, titles.length)).toEqual(titles);
  }
});

test("building: the live step is open with the worker log; finished steps stay folded", () => {
  const out = view("taskbuilding");
  expect(open(out)).toEqual(["Building"]);
  expect(text(out)).toContain("Worker log · live");
  expect(out).toContain('aria-label="Worker log output"');
});

test("verifying: gates stream; the running gate is open, the rest show their state", () => {
  const t = text(view("taskverifying"));
  expect(t).toContain("2 of 5 gates · e2e running");
  for (const s of ["build passed", "docs-check passed", "e2e running", "lint waiting", "test waiting"]) expect(t).toContain(s);
  expect(t).toContain("--- PASS: TestE2E/desktop");
});

test("failed: the failing gate is open with its output", () => {
  const out = view("taskfailed");
  expect(open(out)).toEqual(["Gates failed", "lint"]);
  expect(text(out)).toContain("1 of 5 failed: lint");
  expect(text(out)).toContain("ineffectual assignment to err");
});

test("retry: earlier attempts fold under the trace with their failure", () => {
  const t = text(view("taskretry"));
  expect(t).toContain("1 earlier attempt");
  expect(t).not.toContain("Attempt 1"); // folded until opened
});

test("passed: waiting on you, with merge evidence and changed files; released folds everything", () => {
  const t = text(view("taskpassed"));
  expect(t).toContain("Ready to release PR #341");
  expect(t).toContain("Merges cleanly into main · Verified 9f2c41d0a7be");
  expect(t).toContain("internal/cli/factories_test.go");
  expect(open(view("taskreleased"))).toEqual([]);
  expect(text(view("taskreleased"))).toContain("Released PR #341 · into main");
});

test("screen readers hear the current step and gate progress, never the ticking time", () => {
  expect(view("taskbuilding")).toContain('<p aria-live="polite" class="sr-only">Building</p>');
  expect(view("taskverifying")).toMatch(/aria-live="polite"[^>]*>2 of 5 gates · e2e running</);
  expect(view("taskpassed")).toContain('<p aria-live="polite" class="sr-only">Ready to release</p>');
});

test("a failed refresh keeps the last trace and says so; verify not started yet: gates wait", () => {
  const live = previewTaskLive("taskbuilding")!;
  if (live.show.status !== "ready") throw new Error("fixture");
  const stale = text(html(<TaskLifecycle t={live.show.data} live={{ ...live, refreshError: { code: "EFK_FAILED", message: "x" } as ActionError }} />));
  expect(stale).toContain("Couldn't refresh (EFK_FAILED). Showing the last update; retrying.");
  expect(stale).toContain("Building");
  const v = previewTaskLive("taskverifying")!;
  if (v.show.status !== "ready") throw new Error("fixture");
  const r = v.show.data.runs[0].run_id;
  const log = v.logs[r];
  if (log.status !== "ready") throw new Error("fixture");
  const before = text(html(<TaskLifecycle t={v.show.data} live={{ ...v, logs: { [r]: { status: "ready", data: { ...log.data, gate_live: null, gate_log_live: null } } } }} />));
  expect(before).toContain("Waiting for the gates to start.");
  expect(before).toContain("0 of 5 gates");
});

test("an efk without live gate state (no gate_live field) says the results come with the verdict", () => {
  const v = previewTaskLive("taskverifying")!;
  if (v.show.status !== "ready") throw new Error("fixture");
  const r = v.show.data.runs[0].run_id;
  const log = v.logs[r];
  if (log.status !== "ready") throw new Error("fixture");
  const old = { ...log.data };
  delete old.gate_live;
  delete old.gate_log_live;
  const out = text(html(<TaskLifecycle t={v.show.data} live={{ ...v, logs: { [r]: { status: "ready", data: old } } }} />));
  expect(out).toContain("Gate results appear when verify finishes.");
  expect(out).not.toContain("Waiting for the gates to start.");
  expect(out).not.toContain("0 of 5 gates");
});
