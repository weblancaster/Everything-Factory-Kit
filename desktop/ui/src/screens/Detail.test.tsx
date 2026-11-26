import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import type { PlanShow, TaskShow } from "@/actions";
import { PlanChip, chipClick } from "./PlanChip";
import { PlanFull, TaskFull, planFromTask } from "./Detail";
import { PlanDetails } from "./NeedsYouActions";
import { staticTaskLive, taskLiveOf } from "./task/useTaskLive";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const TASK: TaskShow = {
  id: "self.t101", status: "blocked_human", attempt: 3, last_error: "PR_CONFLICT",
  runs: [
    { run_id: "r1", started_at: "2026-11-17T21:42:00Z", outcome: "verified_fail", model: "m-1", input_tokens: 10, output_tokens: 2, cost_usd: 0.5, usage_source: "harness" },
    { run_id: "r2", started_at: "2026-11-17T23:01:00Z", outcome: "blocked_human", gate_cached: { lint: "r1" } },
  ],
  plan: {
    id: "self", title: "EFK self-improvement", status: "approved", tier: "REVIEWED", context: "Read JSON only.",
    review: { verdict: "PASS", blocker_count: 0, note_count: 3 },
    tasks: { t100: "released", t101: "blocked_human" },
    task_list: [
      { id: "t100", role: "builder", description: "shared encoder", depends_on: [] },
      { id: "t101", role: "builder", description: "feat(cli): factories --json\n\nAdd a --json flag.", depends_on: ["self.t100"] },
      { id: "t102", role: "verifier", description: "check it", depends_on: [] },
    ],
  },
};
const LOGS = { r2: { run_id: "r2", worker_log: "hello", result: { summary: "done" }, truncated: false } };
const task = (t: TaskShow = TASK) => html(<TaskFull live={staticTaskLive(t, LOGS)} onOpenPlan={() => {}} />);
const sections = (out: string) => [...out.matchAll(/<section aria-label="([^"]+)"/g)].map((m) => m[1]);

test("AC-17: task panel: Progress, then Description and Plan; Plan lists every sibling with the current marked", () => {
  const out = task();
  expect(sections(out)).toEqual(["Progress", "Description", "Plan · EFK self-improvement"]);
  const plan = out.match(/<section aria-label="Plan[\s\S]*?<\/section>/)![0];
  for (const id of ["self.t100", "self.t101", "self.t102"]) expect(plan).toContain(id);
  expect(plan.match(/aria-current="true"/g)?.length).toBe(1);
  expect(plan).toMatch(/aria-current="true"[\s\S]*?self\.t101/);
  expect(text(plan)).toContain("Not queued");
  expect(text(plan)).toContain("PASS · 0 blockers · 3 notes");
  expect(text(plan)).toContain("Read JSON only.");
  expect(plan).toContain('>Open<span class="sr-only"> plan ');
  const t = text(out);
  expect(t).toContain("Last error · PR_CONFLICT");
  expect(t).toContain("attempt 3");
  expect(t).toContain("Add a --json flag.");
  expect(t).toContain("self.t100");
  expect(t).toContain("Release needs you PR_CONFLICT");
  expect(t).toContain("1 earlier attempt");
  expect(t).toContain("3 of 4 steps");
  expect(out).not.toContain("hello"); // a finished build stays folded
});
test("AC-17: no plan / old efk: Plan section says so; no invented description", () => {
  const { plan: _p, ...old } = TASK;
  const out = task(old);
  expect(text(out)).toContain("Not part of a plan");
  expect(out).not.toContain(">Open<");
  expect(out).not.toContain('aria-label="Description"');
  expect(html(<TaskFull live={taskLiveOf({ status: "loading" })} onOpenPlan={() => {}} />)).toContain("Loading task");
  const noRuns = task({ ...TASK, status: "queued", last_error: "", runs: [] });
  expect(text(noRuns)).toContain("Waiting for a worker");
  expect(text(noRuns)).toContain("0 of 4 steps");
});
const PLAN: PlanShow = {
  title: "Billing", status: "reviewed", revision: 2, plan: { id: "billing", tier: "HUMAN", context: "Stripe test mode.", tasks: [{ id: "t1", role: "builder", description: "Meter" }, { id: "t2", role: "builder", description: "Invoice", depends_on: ["billing.t1"] }] },
  tasks: { t1: "queued" }, review: { verdict: "PASS", blocker_count: 1, note_count: 2, reviewer_model: "opus" },
  blockers: [{ id: "B1", text: "rollback?" }], notes: [{ id: "N1", text: "name the cron" }, { id: "N2", text: "fixtures" }],
};
test("AC-19: plan panel lists every task with live state, blockers and notes; no G3 → note count only", () => {
  const out = html(<PlanFull show={{ status: "ready", data: PLAN }} />);
  const t = text(out);
  for (const s of ["billing.t1", "billing.t2", "Meter", "Invoice", "Queued", "Not queued", "rollback?", "name the cron", "fixtures", "revision 2", "HUMAN", "opus", "Stripe test mode."]) expect(t).toContain(s);
  const { notes: _n, revision: _r, ...old } = PLAN;
  const o = text(html(<PlanFull show={{ status: "ready", data: old }} />));
  expect(o).toContain("2 notes");
  expect(o).not.toContain("name the cron");
  expect(o).not.toContain("revision");
});
test("planFromTask turns the G2 object into the plan panel's shape", () => {
  const p = planFromTask(TASK.plan!);
  expect(p.plan.id).toBe("self");
  expect(p.plan.tasks.length).toBe(3);
  expect(p.tasks).toEqual(TASK.plan!.tasks);
});
test("AC-16: chip opens the plan and stops the row's own click", () => {
  const out = html(<PlanChip planId="self" label="EFK self-improvement" onOpen={() => {}} />);
  expect(out.match(/data-plan-chip/g)?.length).toBe(1);
  expect(out).toContain("EFK self-improvement");
  let opened = "", stopped = false;
  chipClick((id) => { opened = id; }, "self")({ stopPropagation: () => { stopped = true; } });
  expect(opened).toBe("self");
  expect(stopped).toBe(true);
});

const BLOCKED: PlanShow = {
  title: "Billing", plan: { id: "billing", tasks: [] }, review: { verdict: "BLOCK", blocker_count: 1, note_count: 1, reviewer_model: "opus" },
  blockers: [{ id: "B1", text: "no rollback", line: 7 }], notes: [{ id: "N1", text: "name the cron", line: 3 }],
};
const planOut = (d: PlanShow, revising?: boolean) => text(html(<PlanFull show={{ status: "ready", data: d }} revising={revising} />));
const detailsOut = (d: PlanShow, revising?: boolean) => text(html(<PlanDetails show={d} revising={revising} />));

for (const [name, render] of [["PlanFull", planOut], ["PlanDetails", detailsOut]] as const) {
  test(`${name}: blocked plan lists blockers and notes with line numbers; revision line only when revising`, () => {
    const o = render(BLOCKED);
    for (const s of ["Review blocked · 1 blockers · 1 notes · opus", "Blockers", "Notes", "B1", "no rollback", "line 7", "N1", "name the cron", "line 3"]) expect(o).toContain(s);
    expect(o).not.toContain("Revision in progress");
    expect(render(BLOCKED, true)).toContain("Revision in progress · the planner is answering these notes.");
  });
  test(`${name}: re-review shows the prior notes and the re-review copy`, () => {
    const o = render({ title: "Billing", plan: { id: "billing", tasks: [] }, prior_review: { verdict: "BLOCK", blocker_count: 1 }, prior_blockers: [{ id: "B1", text: "no rollback", line: 7 }], prior_notes: [{ id: "N1", text: "name the cron" }] });
    for (const s of ["Re-review in progress · the reviewer's notes from the last review:", "no rollback", "line 7", "name the cron", "The revised plan is waiting for review; these notes are what it answers."]) expect(o).toContain(s);
    expect(o).not.toContain("No review yet");
  });
  test(`${name}: findings_unavailable shows the recovery copy, never "efk plan show"`, () => {
    const o = render({ ...BLOCKED, blockers: undefined, notes: undefined, findings_unavailable: true });
    expect(o).toContain("The reviewer's notes for this review are missing or damaged and can't be recovered. Revise the plan to get a fresh review.");
    expect(o).toContain("efk plan revise billing");
    expect(o).not.toContain("efk plan show");
    const re = render({ plan: { id: "billing", tasks: [] }, prior_review: { verdict: "BLOCK" }, findings_unavailable: true });
    expect(re).toContain("missing or damaged");
    expect(re).not.toContain("efk plan revise");
  });
  test(`${name}: PASS with no notes renders no empty headings; no review at all says No review yet`, () => {
    const o = render({ plan: { id: "p", tasks: [] }, review: { verdict: "PASS", blocker_count: 0, note_count: 0 } });
    expect(o).not.toContain("Blockers");
    expect(o).not.toContain("Notes");
    expect(render({ plan: { id: "p", tasks: [] } })).toContain("No review yet");
  });
}
test("planFromTask carries findings so a task-opened plan renders like plan show", () => {
  const p = planFromTask({ id: "billing", review: BLOCKED.review, blockers: BLOCKED.blockers, notes: BLOCKED.notes, prior_review: { verdict: "BLOCK" }, prior_blockers: [{ id: "B9", text: "x" }], prior_notes: [], findings_unavailable: false });
  expect(p.blockers).toEqual(BLOCKED.blockers);
  expect(p.notes).toEqual(BLOCKED.notes);
  expect(p.prior_blockers?.[0].id).toBe("B9");
  expect(planOut(p)).toContain("no rollback");
});

test("plan task rows are buttons only when onOpenTask is given and the task is on the board", async () => {
  const { TaskPlanSection } = await import("./Detail");
  expect(task()).not.toMatch(/<button[^>]*>self\.t100<\/button>/);
  const out = html(<TaskPlanSection t={TASK} onOpenTask={() => {}} />);
  expect(out).toMatch(/<button type="button"[^>]*>self\.t100<\/button>/);
  expect(out).not.toMatch(/<button[^>]*>self\.t102<\/button>/); // not queued: no task show yet (AC-15)
  expect(out).toMatch(/<span[^>]*>self\.t102<\/span>/);
  expect(out).toMatch(/aria-current="true"[\s\S]*?self\.t101/);
});
