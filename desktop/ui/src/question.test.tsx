import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { actionKind, answerError, createRunner, replyArgv, MAX_ANSWER } from "./actions";
import { KIND_META, decisionKind, decisions, rowActionsFor } from "./inbox";
import { InboxView } from "./screens/Inbox";
import { FULL } from "./screens/overview.fixtures";
import type { Overview, OverviewItem } from "./overview";
import { DecisionPageView, type DecisionActions } from "./screens/DecisionPane";
import { taskLiveOf } from "./screens/task/useTaskLive";

const q = (extra: Partial<OverviewItem> = {}): OverviewItem => ({
  id: "p.a", kind: "task", title: "p.a", status: "blocked_human", since: null, plan_id: "p",
  error_code: "WORKER_QUESTION", question: "Postgres or SQLite?", ...extra,
});
const withItem = (it: OverviewItem): Overview => {
  const ov = structuredClone(FULL);
  const b = ov.off_path.find((x) => x.id === "needs_you")!;
  b.items = [it, ...b.items];
  b.count = b.items.length;
  return ov;
};
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const p = { factoryId: "efk", factoryName: "F", controls: { daemon: "running" as const, killswitch: false }, selected: null, onSelect: () => {}, lastVisit: null, now: new Date("2026-11-17T23:55:00Z") };

test("AC-14: a worker question is a Question decision with Reply, Cancel and Details", () => {
  expect(actionKind(q())).toBe("question");
  expect(decisionKind(q())).toBe("question");
  expect(actionKind(q({ error_code: "NO_RESULT", question: undefined }))).toBe("task");
  expect(KIND_META.question).toEqual({ label: "Question", tone: "human" });
  expect(rowActionsFor("question").map((a) => `${a.label}/${a.act}/${a.variant}`)).toEqual(["Reply/reply/secondary", "Cancel/cancel/destructive-outline", "Details/details/ghost"]);
  expect(decisions(withItem(q())).map((i) => i.id)).toContain("p.a");
  const t = text(html(<InboxView {...p} data={withItem(q())} />));
  expect(t).toContain("Question");
  expect(t).toContain("Postgres or SQLite?");
  expect(t).toContain("Reply");
});

test("AC-15: reply argv and answer limits in UTF-8 bytes", () => {
  expect(replyArgv("p.a")).toEqual(["reply", "p.a", "--stdin"]);
  expect(MAX_ANSWER).toBe(4000);
  expect(answerError("   ")).toBe("Enter an answer.");
  expect(answerError("a".repeat(4001))).toBe("Keep it under 4000 bytes.");
  expect(answerError("é".repeat(2001))).toBe("Keep it under 4000 bytes.");
  expect(answerError("é".repeat(2000))).toBeNull();
  expect(answerError("  Use 4747.  ")).toBeNull();
});

test("AC-15: the runner sends the answer as stdin, never argv", async () => {
  const calls: unknown[] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => { calls.push([cmd, args]); return {}; };
  const r = createRunner(call, "f", () => {});
  expect(await r.run(replyArgv("p.a"), "Use 4747.")).toBe(true);
  expect(calls).toEqual([["run_action", { id: "f", argv: ["reply", "p.a", "--stdin"], stdin: "Use 4747." }]]);
});

const acts: DecisionActions = { busy: false };
test("AC-14: the decision pane shows the question, Reply and Cancel", () => {
  const out = html(<DecisionPageView item={q()} details={{ kind: "task", live: taskLiveOf({ status: "loading" }) }} actions={{ ...acts, onPrimary: () => {}, onSecondary: () => {} }} top={null} />);
  const t = text(out);
  expect(t).toContain("The worker asks");
  expect(t).toContain("Postgres or SQLite?");
  expect(t).toContain("The worker stopped to ask you. Reply runs the task again with your answer (efk reply); Cancel ends it.");
  expect(out.match(/<button[^>]*data-primary-action[^>]*>[\s\S]*?<\/button>/)?.[0]).toContain("Reply");
  expect(out).toContain(">Cancel<");
  expect(t).not.toContain("Unblock");
});
