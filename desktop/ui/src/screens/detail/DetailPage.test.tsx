import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { neighbours, type SeqEntry } from "@/detailNav";
import { DetailPager, DetailTopBar, PlanPageView, TaskPageView } from "./DetailPage";
import { TaskActions } from "../TaskActions";
import { previewTaskLive } from "../task/task.fixtures";
import { PREVIEW_PLANNER, previewPlanLive } from "../plan/plan.fixtures";
import { taskLiveOf } from "../task/useTaskLive";
import { staticPlanLive } from "../plan/usePlanLive";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const wrap = (n: ReactNode) => html(<QueryClientProvider client={new QueryClient()}>{n}</QueryClientProvider>);
const noop = () => {};
const t = (id: string): SeqEntry => ({ type: "task", id, title: id });
const L = [t("a"), t("b"), t("c")];
const pager = (id: string, live: SeqEntry[] | null = L, last: SeqEntry[] = []) => <DetailPager nav={neighbours(live, last, { type: "task", id })} onPrev={noop} onNext={noop} />;
const buttons = (out: string) => [...out.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => [text(m[2]).trim(), m[1].includes('disabled=""')] as const);
const top = <DetailTopBar backLabel="Back to Pipeline" onBack={noop} pager={pager("b")} />;
const ctx = { factory: "f", call: async () => ({}), onDone: () => {} } as never;
const headerOf = (out: string) => out.match(/<header[\s\S]*?<\/header>/)![0];

test("pager: position, disabled ends, moved, loading, polite live region", () => {
  const mid = html(pager("b"));
  expect(mid).toContain('aria-label="Previous and next"');
  expect(text(mid)).toContain("2 of 3");
  expect(mid).toContain('aria-live="polite"');
  expect(buttons(mid)).toEqual([["Previous", false], ["Next", false]]);
  expect(buttons(html(pager("a")))).toEqual([["Previous", true], ["Next", false]]);
  expect(buttons(html(pager("c")))).toEqual([["Previous", false], ["Next", true]]);
  const moved = html(pager("b", [t("a"), t("c")], L));
  expect(text(moved)).toContain("Not in this list now");
  expect(buttons(moved)).toEqual([["Previous", false], ["Next", false]]);
  const loading = html(pager("b", null, []));
  expect(text(loading)).not.toContain("Not in this list now");
  expect(text(loading)).not.toContain(" of ");
  expect(buttons(loading)).toEqual([["Previous", true], ["Next", true]]);
});

test("task page: CTAs above the right card, not in the header; Progress in main; Description + Plan in the aside", () => {
  const out = wrap(<TaskPageView taskId="self.t101" title="feat(cli): factories --json for desktop" live={previewTaskLive("taskpassed")!} top={top}
    actions={<TaskActions ctx={ctx} taskId="self.t101" status="verified_pass" />} onOpenPlan={noop} onOpenTask={noop} />);
  expect(out).toContain("data-detail-page");
  expect(out.indexOf('Back<span class="sr-only"> to Pipeline</span>')).toBeGreaterThan(-1);
  expect(out.indexOf('Back<span class="sr-only"> to Pipeline</span>')).toBeLessThan(out.indexOf("<h1"));
  expect(out.indexOf('aria-label="Previous and next"')).toBeLessThan(out.indexOf("<h1"));
  expect(out).toMatch(/<h1 id="detail-title" tabindex="-1"[^>]*>feat\(cli\): factories --json for desktop<\/h1>/);
  expect(text(out)).toContain("Task · self.t101");
  expect(headerOf(out)).not.toContain("<button");
  const actionsAt = out.indexOf("data-detail-actions");
  expect(out.indexOf('aria-label="Progress"')).toBeLessThan(actionsAt);
  expect(actionsAt).toBeLessThan(out.indexOf("<aside"));
  expect(out.slice(actionsAt, out.indexOf("<aside"))).toContain(">Release<");
  expect(out).toMatch(/data-detail-actions="true" class="[^"]*\border-first\b[^"]*\bxl:order-none\b/);
  // Buttons keep their natural width: the CTA column does not stretch its children.
  expect(out).toMatch(/data-detail-actions="true" class="[^"]*\bitems-start\b/);
  const aside = out.match(/<aside aria-label="Task details"[\s\S]*?<\/aside>/)![0];
  expect(aside).toContain('aria-label="Description"');
  expect(aside).toContain('aria-label="Plan · EFK self-improvement"');
  expect(aside).not.toContain('aria-label="Progress"');
  expect(aside).toMatch(/<button type="button"[^>]*>self\.t100<\/button>/);
  expect(out).toContain("xl:grid-cols-3");
  expect(out).toContain("xl:col-span-2");
  expect(out).not.toContain("data-slideover");
});

test("task page loading and error keep Back and the pager; main spans the full width", () => {
  const loading = html(<TaskPageView taskId="x" title="x" live={taskLiveOf({ status: "loading" })} top={top} />);
  expect(text(loading)).toContain("Loading task");
  expect(loading).toContain('Back<span class="sr-only"> to Pipeline</span>');
  expect(loading).toContain('aria-label="Previous and next"');
  expect(loading).toContain("xl:col-span-3");
  const err = html(<TaskPageView taskId="x" title="x" live={taskLiveOf({ status: "error", error: { code: "TASK_NOT_FOUND", message: "no task x" } })} top={top} />);
  expect(text(err)).toContain("TASK_NOT_FOUND");
  expect(err).toContain('aria-label="Previous and next"');
  expect(err).toContain(">Retry<");
  expect(err).not.toContain("<aside");
  const withCtas = html(<TaskPageView taskId="x" title="x" live={taskLiveOf({ status: "loading" })} top={top} actions={<button type="button">Unblock</button>} />);
  expect(withCtas.slice(withCtas.indexOf("data-detail-actions"))).toContain(">Unblock<");
});

test("plan page: progress and tasks in main, CTAs above the Context + Review card", () => {
  const out = html(<PlanPageView planId="self" title="EFK self-improvement" live={previewPlanLive("planrunning")} top={top}
    actions={<button type="button">Approve</button>} onOpenTask={noop} />);
  expect(out).toMatch(/<h1[^>]*>EFK self-improvement<\/h1>/);
  expect(text(out)).toContain("Plan · self");
  expect(headerOf(out)).not.toContain("<button");
  expect(out.indexOf('aria-label="Plan progress"')).toBeLessThan(out.indexOf("data-detail-actions"));
  expect(out.indexOf('aria-label="Tasks · 3"')).toBeLessThan(out.indexOf("data-detail-actions"));
  expect(out.slice(out.indexOf("data-detail-actions"), out.indexOf("<aside"))).toContain(">Approve<");
  const aside = out.match(/<aside aria-label="Plan details"[\s\S]*?<\/aside>/)![0];
  expect(aside).toContain('aria-label="Context"');
  expect(aside).toContain('aria-label="Review"');
  expect(out).toMatch(/<button type="button"[^>]*>self\.t101<\/button>/);
});

test("plan page loading, error and PLAN_NOT_FOUND", () => {
  expect(text(html(<PlanPageView planId="p" title="p" live={staticPlanLive("p", { status: "loading" }, null, null)} top={top} />))).toContain("Loading plan");
  const err = html(<PlanPageView planId="p" title="p" live={staticPlanLive("p", { status: "error", error: { code: "COMMAND_FAILED", message: "boom" } }, null, null)} top={top} />);
  expect(text(err)).toContain("COMMAND_FAILED");
  expect(err).toContain('Back<span class="sr-only"> to Pipeline</span>');
  const notFound = { status: "error" as const, error: { code: "PLAN_NOT_FOUND", message: "no plan p" } };
  expect(text(html(<PlanPageView planId="p" title="p" live={staticPlanLive("p", notFound, null, null)} top={top} />))).toContain("PLAN_NOT_FOUND");
  expect(text(html(<PlanPageView planId="self" title="self" live={staticPlanLive("self", notFound, PREVIEW_PLANNER("claimed"), null)} top={top} />))).not.toContain("PLAN_NOT_FOUND.");
});

import { skipFor } from "./LiveDetail";
test("a pending decision keeps the task actions it does not cover", () => {
  const d = (kind: string) => ({ id: "x", kind, title: "x", status: "s", since: null });
  expect(skipFor(null)).toEqual([]);
  expect(skipFor(d("release"))).toEqual(["release"]);
  expect(skipFor(d("task"))).toEqual(["unblock", "cancel"]);
  expect(skipFor(d("plan-stuck"))).toEqual(["unblock", "cancel"]);
});

test("the last section of a card has no bottom padding or divider", () => {
  const task = wrap(<TaskPageView taskId="self.t101" title="t" live={previewTaskLive("taskpassed")!} top={top} onOpenPlan={noop} onOpenTask={noop} />);
  const cls = (out: string, label: string) => out.match(new RegExp(`<section aria-label="${label}" class="([^"]*)"`))![1].split(" ");
  for (const label of ["Progress", "Description"]) expect(cls(task, label)).toContain("last:pb-0");
  expect(cls(task, "Progress")).toContain("last:border-b-0");
  const plan = html(<PlanPageView planId="self" title="p" live={previewPlanLive("planrunning")} top={top} onOpenTask={noop} />);
  expect(cls(plan, "Plan progress")).toContain("last:pb-0");
  expect(cls(plan, "Plan progress")).toContain("last:border-b-0");
});
