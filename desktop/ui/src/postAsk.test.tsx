import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import { PostAskFlags, onAskSent, postAskGate } from "./postAsk";
import { BoardView } from "./screens/Board";
import { FULL } from "./screens/overview.fixtures";
import { itemStatus } from "./time";
import type { Overview, OverviewItem } from "@/overview";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const TITLE = "Add CSV export to billing";
const planner = (status: string): OverviewItem => ({ id: "ask-billing.plan", kind: "task", title: TITLE, status, since: null, plan_id: "ask-billing" });
const withBuckets = (planning: OverviewItem[], blocked: OverviewItem[] = []): Overview => ({
  ...FULL,
  stages: FULL.stages.map((s) => (s.id === "planning" ? { ...s, count: planning.length, task_count: planning.length, items: planning } : s)),
  off_path: FULL.off_path.map((s) => (s.id === "blocked" ? { ...s, count: blocked.length, task_count: blocked.length, items: blocked } : s)),
});

/** One factory's session: empty pre-send cache, a send, then fetch results. Mirrors OverviewScreen's wiring. */
function session() {
  const flags = new PostAskFlags();
  const cache = new QueryClient();
  cache.setQueryData(["overview", "f1"], FULL); // pre-send cache that must not survive the send
  let data: Overview | undefined = FULL;
  const send = () => { const href = onAskSent(flags, cache, "f1"); data = cache.getQueryData(["overview", "f1"]); return href; };
  const view = (failed = false) => postAskGate(flags.has("f1"), { hasData: !!data, failed });
  const fetched = (d: Overview) => { data = d; cache.setQueryData(["overview", "f1"], d); if (postAskGate(flags.has("f1"), { hasData: true, failed: false }).view === "normal") flags.clear("f1"); };
  return { flags, send, view, fetched, data: () => data };
}
const board = (s: ReturnType<typeof session>, failed = false) =>
  html(<BoardView stages={["planning"]} data={s.data()} error={failed ? { code: "X", message: "x" } : null} awaitingPostAsk={s.flags.has("f1")} />);

test("send: link target, cache emptied, flag set; in flight is loading, not empty", () => {
  const s = session();
  expect(s.send()).toBe("#f/f1/board?stage=planning");
  expect(s.data()).toBeUndefined();
  expect(s.flags.has("f1")).toBe(true);
  expect(s.view().view).toBe("loading");
  const out = board(s);
  expect(out).toContain('aria-busy="true"');
  expect(text(out)).not.toContain("Nothing in this stage");
});

test("failed refetch: error with Retry, not empty, flag still set", () => {
  const s = session(); s.send();
  expect(s.view(true).view).toBe("error");
  const out = board(s, true);
  expect(text(out)).toContain("Couldn't load the pipeline.");
  expect(text(out)).toContain("Retry");
  expect(text(out)).not.toContain("Nothing in this stage");
  expect(s.flags.has("f1")).toBe(true);
});

test("success: flag cleared, planner row shown with the readable title", () => {
  const s = session(); s.send();
  s.fetched(withBuckets([planner("queued")]));
  expect(s.flags.has("f1")).toBe(false);
  const t = text(board(s));
  expect(t).toContain(TITLE);
  expect(t).toContain("Waiting for planner");
});

test("lifecycle: claimed poll shows Planning, no loading or waiting copy", () => {
  const s = session(); s.send();
  s.fetched(withBuckets([planner("queued")]));
  s.fetched(withBuckets([planner("claimed")]));
  const out = board(s);
  expect(text(out)).toContain("Planning");
  expect(out).not.toContain("aria-busy");
  expect(text(out)).not.toContain("Waiting for planner");
});

test("lifecycle: later poll without the task shows regular content and never re-sets the flag", () => {
  const s = session(); s.send();
  s.fetched(withBuckets([planner("queued")]));
  s.fetched(withBuckets([{ id: "billing", kind: "plan", title: "Billing CSV", status: "draft", since: null }]));
  expect(s.flags.has("f1")).toBe(false);
  expect(text(board(s))).toContain("Billing CSV");
  s.fetched(withBuckets([]));
  expect(s.flags.has("f1")).toBe(false);
  expect(text(board(s))).toContain("Nothing in this stage");
});

test("lifecycle: blocked planner task shows in Blocked with title and existing label", () => {
  const s = session(); s.send();
  s.fetched(withBuckets([planner("queued")]));
  s.fetched(withBuckets([], [planner("blocked")]));
  expect(s.flags.has("f1")).toBe(false);
  // The Board renders stage buckets only; off-path buckets are not drawn there. The blocked planner row
  // arrives in the existing blocked bucket with its readable title and the existing "Blocked" label.
  const row = s.data()?.off_path.find((x) => x.id === "blocked")?.items[0];
  expect(row?.title).toBe(TITLE);
  expect(itemStatus("blocked", row!).label).toBe("Blocked");
  expect(text(board(s))).not.toContain("aria-busy");
});

test("first successful payload without the task still clears the flag; only a new send sets it again", () => {
  const s = session(); s.send();
  s.fetched(withBuckets([]));
  expect(s.flags.has("f1")).toBe(false);
  s.fetched(withBuckets([planner("claimed")]));
  expect(s.flags.has("f1")).toBe(false);
  s.send();
  expect(s.flags.has("f1")).toBe(true);
  expect(s.view().view).toBe("loading");
});

test("planner-row labels apply only to ask- task rows in planning", () => {
  const row = (status: string, plan_id: string, id = "x.plan") => ({ kind: "task", status, plan_id, id });
  expect(itemStatus("planning", row("queued", "ask-a")).label).toBe("Waiting for planner");
  expect(itemStatus("planning", row("claimed", "ask-a")).label).toBe("Planning");
  expect(itemStatus("planning", row("submitted", "ask-a")).label).toBe("Drafting plan");
  expect(itemStatus("planning", row("verified_fail", "ask-a")).label).toBe("Planning failed, retrying");
  expect(itemStatus("planning", row("claimed", "revise-a-r1")).label).toBe("Building");
  expect(itemStatus("planning", row("queued", "billing")).label).toBe("Queued");
  expect(itemStatus("blocked", row("blocked", "ask-a")).label).toBe("Blocked");
  expect(itemStatus("building", row("claimed", "ask-a")).label).toBe("Building");
  expect(itemStatus("planning", { kind: "plan", status: "draft", plan_id: "ask-a" }).label).toBe("Queued");
});
