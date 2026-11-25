process.env.TZ = "America/Los_Angeles";
import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { actionKind, approveArgv, unblockArgv } from "./actions";
import { KIND_META, decisionKind, decisions, planChipFor, rowActionsFor } from "./inbox";
import { DecisionPane, type DecisionActions } from "./screens/DecisionPane";
import { InboxView } from "./screens/Inbox";
import { BoardView } from "./screens/Board";
import { FULL } from "./screens/overview.fixtures";
import { taskLiveOf } from "./screens/task/useTaskLive";
import type { Overview, OverviewItem } from "./overview";

const stuck = (extra: Partial<OverviewItem> = {}): OverviewItem => ({
  id: "review-stuck:billing", kind: "plan-stuck", title: "Billing export", status: "NO_RESULT", since: null,
  plan_id: "billing", task_id: "billing.plan-review", error_code: "NO_RESULT", log_line: "error: no credentials for provider", ...extra,
});
const withStuck = (it: OverviewItem): Overview => {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  b.items = [it, ...b.items];
  b.count = b.items.length;
  return ov;
};
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const acts: DecisionActions = { busy: false };
const p = { factoryId: "efk", factoryName: "F", controls: { daemon: "running" as const, killswitch: false }, selected: null, onSelect: () => {}, lastVisit: null, now: new Date("2026-11-17T23:55:00Z") };

test("AC11: plan-stuck is a decision with the Review stuck badge, Details… and Retry, no plan chip", () => {
  expect(actionKind(stuck())).toBe("plan-stuck");
  expect(decisionKind(stuck())).toBe("plan-stuck");
  expect(KIND_META["plan-stuck"]).toEqual({ label: "Review stuck", tone: "bad" });
  expect(rowActionsFor("plan-stuck")).toEqual([{ act: "open", label: "Details…", variant: "ghost" }, { act: "unblock", label: "Retry", variant: "secondary" }]);
  expect(planChipFor(stuck())).toBeNull();
  expect(decisions(withStuck(stuck())).map((i) => i.id)).toContain("review-stuck:billing");
  const t = text(html(<InboxView {...p} data={withStuck(stuck())} />));
  expect(t).toContain("Review stuck");
  expect(t).toContain("Details…");
  expect(t).toContain("Retry");
  expect(t).toContain("billing · NO_RESULT");
});

test("AC11/AC13: Retry is `efk unblock <task_id>`, never an approve or a concatenated id", () => {
  expect(unblockArgv(stuck())).toEqual(["unblock", "billing.plan-review"]);
  expect(unblockArgv(stuck({ task_id: "odd.id" }))).toEqual(["unblock", "odd.id"]);
  expect(unblockArgv({ id: "self.t1", kind: "task", title: "t" })).toEqual(["unblock", "self.t1"]);
  expect(approveArgv(stuck(), "tok")[0]).not.toBe("unblock");
  expect(unblockArgv(stuck()).join(" ")).not.toContain("approve");
});

test("AC12: the slide-over shows the error, first log line, note and Retry review / Cancel task; never 'twice'", () => {
  const out = html(<DecisionPane item={stuck()} details={{ kind: "task", live: taskLiveOf({ status: "loading" }) }} actions={{ ...acts, onPrimary: () => {}, onSecondary: () => {} }} onClose={() => {}} />);
  const t = text(out);
  expect(t).toContain("Review stuck");
  expect(t).toContain("review-stuck:billing");
  expect(t).toContain("Review stuck · NO_RESULT. The reviewer finished without a result and the automatic retry did not help; Retry runs it again (efk unblock).");
  expect(t).toContain("error: no credentials for provider");
  expect(t).not.toContain("twice");
  expect(out.match(/<button[^>]*data-primary-action[^>]*>[\s\S]*?<\/button>/)?.[0]).toContain("Retry review");
  expect(t).toContain("Cancel task");
  expect(t).not.toContain("Approve");
});

test("log line: empty is omitted, long and unicode lines render whole and wrap", () => {
  const none = text(html(<DecisionPane item={stuck({ log_line: "" })} details={{ kind: "item" }} actions={acts} onClose={() => {}} />));
  expect(none).not.toContain("First log line");
  const long = "日本語のログ " + "x".repeat(400) + " 🚀";
  const out = html(<DecisionPane item={stuck({ log_line: long })} details={{ kind: "item" }} actions={acts} onClose={() => {}} />);
  expect(out).toContain(long);
  expect(out).toContain("break-words");
});

test("AC14: a planning row with status review_stuck shows a Review stuck badge, a draft does not", () => {
  const ov = structuredClone(FULL);
  const pl = ov.stages.find((s) => s.id === "planning")!;
  pl.items = [{ id: "billing", kind: "plan", title: "Billing export", status: "review_stuck", since: null }, { id: "other", kind: "plan", title: "Other", status: "draft", since: null }];
  pl.count = 2;
  const out = html(<BoardView data={ov} stages={["planning"]} onBack={() => {}} />);
  expect((out.match(/>Review stuck</g) ?? []).length).toBe(1);
});

test("old efk without plan-stuck / review_stuck: nothing new is shown", () => {
  const out = text(html(<InboxView {...p} data={FULL} />));
  expect(out).not.toContain("Review stuck");
  expect(actionKind({ id: "review-stuck:x", kind: "mystery", title: "x" })).toBeNull();
});

import { cancelTarget } from "./screens/LiveInbox";
test("Cancel on a stuck review cancels its blocked review task, not the decision id", () => {
  expect(cancelTarget(stuck())).toEqual({ id: "billing.plan-review", status: "blocked" });
  expect(cancelTarget({ id: "self.t1", kind: "task", title: "t", status: "blocked_human", since: null })).toEqual({ id: "self.t1", status: "blocked_human" });
});

test("keyboard: Retry and Details… are real buttons in the row; the pane's primary is a button", () => {
  const out = html(<InboxView {...p} data={withStuck(stuck())} />);
  expect(out).toMatch(/<button type="button"[^>]*><span[^>]*>Details…<\/span><\/button>/);
  expect(out).toMatch(/<button type="button"[^>]*><span[^>]*>Retry<\/span><\/button>/);
});
