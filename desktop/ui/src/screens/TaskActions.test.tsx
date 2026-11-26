import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { TaskActions } from "./TaskActions";
import { TaskFull } from "./Detail";
import { staticTaskLive } from "./task/useTaskLive";
import { ConfigDiff, PlanDetails, RoutineDetails, type ActionsCtx } from "./NeedsYouActions";

const ctx = { factory: "f", call: async () => ({}), onDone: () => {} } as unknown as ActionsCtx;
const wrap = (n: ReactNode) => html(<QueryClientProvider client={new QueryClient()}>{n}</QueryClientProvider>);

test("overflow-auto appears in the task view only on log and gate output blocks", () => {
  expect(html(<TaskFull live={staticTaskLive({ id: "p.a", status: "claimed", attempt: 1, last_error: "", runs: [] })} />)).not.toMatch(/(?<!-)overflow-auto/);
  const show = { id: "p.a", status: "submitted", attempt: 1, last_error: "", runs: [{ run_id: "r1", started_at: "2026-11-17T20:00:00Z", outcome: "submitted" }] };
  const out = html(<TaskFull live={staticTaskLive(show, { r1: { run_id: "r1", worker_log: "x", result: null, truncated: false, gate_log: null, gate_log_live: "== gate a\nA\n", gate_live: { current: "a", codes: {} } } }, ["a", "b"])} />);
  const hits = out.match(/<[^>]*overflow-auto[^>]*>/g) ?? [];
  expect(hits).toHaveLength(1);
  expect(hits[0]).toContain('aria-label="a gate output"');
});

test("detail bodies add no height cap or overflow", () => {
  const plan = { title: "T", plan: { id: "p", tasks: [{ id: "p.a", description: "d" }] }, review: null } as never;
  expect(html(<PlanDetails show={plan} />)).not.toMatch(/max-h-|overflow-auto/);
  expect(html(<ConfigDiff changes={[{ path: "a", from: 1, to: 2 }] as never} />)).not.toMatch(/max-h-|overflow-auto/);
  expect(html(<RoutineDetails show={{ id: "r", schedule: "@daily", timezone: "UTC", tier: "reversible", tasks: [] } as never} />)).not.toMatch(/max-h-|overflow-auto/);
  const out = html(<TaskFull live={staticTaskLive({ id: "p.a", status: "queued", attempt: 1, runs: [], last_error: "" })} />);
  expect(out).not.toMatch(/max-h-\[70vh\]|overflow-auto/);
});

test("task actions are plain buttons, never a drawer; a terminal task has none", () => {
  expect(wrap(<TaskActions ctx={ctx} taskId="p.a" status="verified_pass" />)).not.toContain("data-slideover");
  expect(wrap(<TaskActions ctx={ctx} taskId="p.a" status="done" />)).toBe("");
});

const detail = (auto_approve?: { enabled: boolean; ceiling?: string }) =>
  html(<TaskFull live={staticTaskLive({ id: "p.a", status: "queued", attempt: 1, runs: [], last_error: "", auto_approve })} />);

test("task detail offers no auto-approve control", () => {
  for (const t of ["Auto-approve " + "this task", "Turn on", "Auto-approve ceiling"]) expect(detail({ enabled: false })).not.toContain(t);
  for (const t of ["Auto-approve " + "this task", "Turn on", "Turn off", "Auto-approve ceiling"]) expect(detail()).not.toContain(t);
});

test("enabled auto-approve shows as read-only text", () => {
  const out = detail({ enabled: true, ceiling: "irreversible" });
  expect(out).toContain("Auto-approve: on, up to irreversible");
  expect(out).not.toContain("Turn off");
  expect(out).not.toContain("<select");
  expect(out).not.toMatch(/<button[^>]*>[^<]*Auto-approve/);
  expect(detail({ enabled: true })).toContain("Auto-approve: on, up to reversible");
});

test("disabled or absent auto-approve shows nothing", () => {
  expect(detail({ enabled: false })).not.toContain("Auto-approve");
  expect(detail()).not.toContain("Auto-approve");
});
