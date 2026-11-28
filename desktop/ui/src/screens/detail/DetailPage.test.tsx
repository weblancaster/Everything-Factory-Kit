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

test("task page: CTAs at the top of the right card in one row; Progress card then Description card in main", () => {
  const out = wrap(<TaskPageView taskId="self.t101" title="feat(cli): factories --json for desktop" live={previewTaskLive("taskpassed")!} top={top}
    actions={<TaskActions ctx={ctx} taskId="self.t101" status="verified_pass" />} onOpenPlan={noop} onOpenTask={noop} />);
  expect(out.indexOf('Back<span class="sr-only"> to Pipeline</span>')).toBeLessThan(out.indexOf("<h1"));
  expect(out).toMatch(/<h1 id="detail-title" tabindex="-1"[^>]*>feat\(cli\): factories --json for desktop<\/h1>/);
  expect(headerOf(out)).not.toContain("<button");
  const asideAt = out.indexOf("<aside");
  const actionsAt = out.indexOf("data-detail-actions");
  expect(asideAt).toBeGreaterThan(out.indexOf('aria-label="Plan · EFK self-improvement"'));
  // First element of the right card: <aside …><div class="…rounded-lg bg-card…"><div data-detail-actions …>
  expect(out.slice(asideAt, actionsAt)).toMatch(/^<aside[^>]*><div class="[^"]*rounded-lg bg-card[^"]*"><div $/);
  expect(actionsAt).toBeLessThan(out.indexOf("</aside>"));
  expect(out).toMatch(/data-detail-actions="true" role="group" aria-label="Actions" class="/);
  expect(out.match(/data-detail-actions="true"[^>]*class="([^"]*)"/)![1].split(" ")).toEqual(expect.arrayContaining(["border-b", "pb-4", "last:border-b-0", "last:pb-0"]));
  expect(out.slice(actionsAt, out.indexOf("</aside>"))).toContain(">Release<");
  expect(out).not.toContain("data-detail-side");
  expect(out).not.toContain("data-detail-head");
  // Below xl the right card comes first (D6); from xl, DOM order (main, then right card).
  expect(out.match(/<aside aria-label="[^"]*" class="([^"]*)"/)![1].split(" ")).toEqual(expect.arrayContaining(["order-first", "xl:order-none"]));
  // Two cards in main: Progress, then Description + Plan.
  const cards = [...out.matchAll(/<div class="flex min-w-0 flex-col gap-4 rounded-lg bg-card p-6 shadow-1">/g)].map((m) => m.index!);
  const progressAt = out.indexOf('aria-label="Progress"');
  const descAt = out.indexOf('aria-label="Description"');
  expect(cards[0]).toBeLessThan(progressAt);
  expect(cards[1]).toBeGreaterThan(progressAt);
  expect(cards[1]).toBeLessThan(descAt);
  expect(descAt).toBeLessThan(out.indexOf('aria-label="Plan · EFK self-improvement"'));
  expect(out).toMatch(/<button type="button"[^>]*>self\.t100<\/button>/);
  expect(out).toContain("xl:grid-cols-3");
  expect(out).toContain("xl:col-span-2");
  const aside = out.match(/<aside aria-label="Task facts"[\s\S]*<\/aside>/)![0];
  for (const g of ["Run", "Usage", "Time", "Delivery"]) expect(aside).toContain(`data-facts-group="${g}"`);
  expect(aside.indexOf("data-detail-actions")).toBeLessThan(aside.indexOf('data-facts-group="Run"'));
  expect(aside).not.toContain('aria-label="Progress"');
  expect(aside).not.toContain('aria-label="Description"');
  expect(aside).toMatch(/data-fact-row="Gates"[\s\S]*?5 of 5 passed/);
  const desc = out.match(/<section aria-label="Description"[\s\S]*?<\/section>/)![0];
  expect(desc.match(/<p class="([^"]*)"/)![1].split(" ")).toContain("max-w-3xl");
  expect(out.match(/<p class="([^"]*)">Improve efk itself; the desktop reads JSON only\.<\/p>/)![1].split(" ")).toContain("max-w-3xl");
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

test("plan page: Progress card, then a Context + Review + Tasks card; CTAs then plan facts in the right card", () => {
  const out = html(<PlanPageView planId="self" title="EFK self-improvement" live={previewPlanLive("planrunning")} top={top}
    actions={<button type="button">Approve</button>} onOpenTask={noop} />);
  expect(out).toMatch(/<h1[^>]*>EFK self-improvement<\/h1>/);
  expect(text(out)).toContain("Plan · self");
  expect(headerOf(out)).not.toContain("<button");
  const main = out.slice(out.indexOf("</header>"), out.indexOf("<aside"));
  const cards = main.split('rounded-lg bg-card').slice(1);
  expect(cards.length).toBe(2);
  expect(cards[0]).toContain('aria-label="Plan progress"');
  expect(cards[1].indexOf('aria-label="Context"')).toBeLessThan(cards[1].indexOf('aria-label="Review"'));
  expect(cards[1].indexOf('aria-label="Review"')).toBeLessThan(cards[1].indexOf('aria-label="Tasks · 3"'));
  expect(cards[1]).toContain("max-w-3xl");
  const aside = out.match(/<aside aria-label="Plan facts" class="order-first[^"]*"[\s\S]*?<\/aside>/)![0];
  expect(aside.indexOf(">Approve<")).toBeLessThan(aside.indexOf('data-facts-group="Plan"'));
  for (const g of ["Plan", "Review", "Tasks", "Time"]) expect(aside).toContain(`<section data-facts-group="${g}"`);
  expect(out.match(/aria-label="Review"/g)?.length).toBe(1);
  expect(aside).toMatch(/data-fact-row="Waiting for approval"[\s\S]*?>4m 45s</);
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

import { skipFor, taskPageActions } from "./LiveDetail";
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

test("task page CTAs: undefined with no action and no decision; decision buttons and task actions share one row", () => {
  expect(taskPageActions(null, ctx, "x", "released", null)).toBeUndefined();
  expect(taskPageActions(null, ctx, "x", "cancelled", null)).toBeUndefined();
  expect(taskPageActions(null, ctx, "x", undefined, null)).toBeUndefined();
  const one = wrap(<>{taskPageActions(null, ctx, "x", "verified_pass", null)}</>);
  expect(text(one)).toContain("Release");
  const parts = { buttons: <button type="button">Approve</button>, reason: null, binding: null, extras: <p>note</p> };
  const both = wrap(<>{taskPageActions(parts, ctx, "x", "verified_pass", { id: "x", kind: "release", title: "x", status: "s", since: null })}</>);
  const row = both.match(/<div data-cta-row="true"[^>]*>[\s\S]*?<\/div>/)![0];
  expect(text(row)).toContain("Approve");
  expect(text(row)).toContain("Cancel");
  expect(text(row)).not.toContain("Release");
  expect(both.indexOf("data-cta-row")).toBeLessThan(both.indexOf(">note<"));
});
