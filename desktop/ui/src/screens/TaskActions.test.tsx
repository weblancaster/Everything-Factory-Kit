import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ItemDrawer, TaskActions, TaskDetailView, TaskDrawer } from "./TaskActions";
import { ConfigDiff, PlanDetails, RoutineDetails, type ActionsCtx } from "./NeedsYouActions";

const ctx = { factory: "f", call: async () => ({}), onDone: () => {} } as unknown as ActionsCtx;
const wrap = (n: ReactNode) => html(<QueryClientProvider client={new QueryClient()}>{n}</QueryClientProvider>);
const noop = () => {};
const itemOut = (item: { id: string; kind: string; title: string; status: string }, needsYou?: boolean) =>
  wrap(<ItemDrawer ctx={ctx} item={item as never} onClose={noop} needsYou={needsYou} />);

test("task details without a snapshot open in the right SlideOver", () => {
  const out = wrap(<TaskDrawer ctx={ctx} taskId="p.a" status="running" onClose={noop} />);
  expect(out).toContain("data-slideover");
  expect(out).not.toContain("max-w-lg");
});

test("ItemDrawer for a task opens the SlideOver", () => {
  expect(itemOut({ id: "p.a", kind: "task", title: "A", status: "running" })).toContain("data-slideover");
});

test("task actions sit in the footer, with no text Close button", () => {
  const out = wrap(<TaskDrawer ctx={ctx} taskId="p.a" status="verified_pass" onClose={noop} />);
  expect(out).toContain("<footer");
  expect(out.indexOf("<footer")).toBeLessThan(out.indexOf("Release"));
  expect(out.match(/>Close</g) ?? []).toHaveLength(0);
});

test("terminal task has no footer", () => {
  expect(wrap(<TaskDrawer ctx={ctx} taskId="p.a" status="done" onClose={noop} />)).not.toContain("<footer");
});

test("plan details: SlideOver, actions in footer, no text Close", () => {
  const out = itemOut({ id: "plan:x", kind: "plan", title: "X", status: "awaiting_approval" }, true);
  expect(out).toContain("data-slideover");
  expect(out).toContain("<footer");
  expect(out.indexOf("<footer")).toBeLessThan(out.indexOf("Approve"));
  expect(out.match(/>Close</g) ?? []).toHaveLength(0);
});

test("plan without actions has no footer", () => {
  expect(itemOut({ id: "plan:x", kind: "plan", title: "X", status: "awaiting_approval" })).not.toContain("<footer");
});

test("item sheet: SlideOver; non-actionable item has no footer", () => {
  const out = itemOut({ id: "e1", kind: "other", title: "E", status: "x" });
  expect(out).toContain("data-slideover");
  expect(out).not.toContain("<footer");
  expect(out.match(/>Close</g) ?? []).toHaveLength(0);
});

test("overflow-auto appears in a drawer only on the worker log", () => {
  expect(wrap(<TaskDrawer ctx={ctx} taskId="p.a" status="running" onClose={noop} />)).not.toMatch(/(?<!-)overflow-auto/);
  const show = { status: "ready", data: { status: "running", attempt: 1, runs: [{ run_id: "r1", started_at: "", outcome: "ok" }], last_error: "" } } as never;
  const out = html(<TaskDetailView taskId="p.a" show={show} log={{ status: "ready", data: { worker_log: "x", truncated: false } } as never} onSelectRun={noop} />);
  const hits = out.match(/<[^>]*overflow-auto[^>]*>/g) ?? [];
  expect(hits).toHaveLength(1);
  expect(hits[0]).toContain("Worker log output");
});

test("detail bodies add no height cap or overflow", () => {
  const plan = { title: "T", plan: { id: "p", tasks: [{ id: "p.a", description: "d" }] }, review: null } as never;
  expect(html(<PlanDetails show={plan} />)).not.toMatch(/max-h-|overflow-auto/);
  expect(html(<ConfigDiff changes={[{ path: "a", from: 1, to: 2 }] as never} />)).not.toMatch(/max-h-|overflow-auto/);
  expect(html(<RoutineDetails show={{ id: "r", schedule: "@daily", timezone: "UTC", tier: "reversible", tasks: [] } as never} />)).not.toMatch(/max-h-|overflow-auto/);
  const show = { status: "ready", data: { status: "running", attempt: 1, runs: [], last_error: "" } } as never;
  const out = html(<TaskDetailView taskId="p.a" show={show} log={{ status: "loading" } as never} onSelectRun={noop} />);
  expect(out).not.toMatch(/max-h-\[70vh\]|overflow-auto/);
});

test("quick decisions stay centered and scroll as one dialog", () => {
  const out = wrap(<TaskActions ctx={ctx} taskId="p.a" status="verified_pass" />);
  expect(out).not.toContain("data-slideover");
});

const showWith = (auto_approve?: { enabled: boolean; ceiling?: string }) =>
  ({ status: "ready", data: { status: "running", attempt: 1, runs: [], last_error: "", auto_approve } }) as never;
const detail = (auto_approve?: { enabled: boolean; ceiling?: string }) =>
  html(<TaskDetailView taskId="p.a" show={showWith(auto_approve)} log={{ status: "loading" }} />);

test("task detail offers no auto-approve control", () => {
  const out = wrap(<TaskDrawer ctx={ctx} taskId="p.a" status="running" onClose={noop} />);
  for (const t of ["Auto-approve " + "this task", "Turn on", "Turn off", "Auto-approve ceiling"]) expect(out).not.toContain(t);
  for (const t of ["Auto-approve " + "this task", "Turn on", "Auto-approve ceiling"]) expect(detail({ enabled: false })).not.toContain(t);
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
