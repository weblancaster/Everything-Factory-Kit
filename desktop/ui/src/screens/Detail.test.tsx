import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import type { PlanShow, TaskShow } from "@/actions";
import { PlanChip, chipClick } from "./PlanChip";
import { PlanFull, TaskFull, planFromTask } from "./Detail";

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
const LOG = { status: "ready" as const, data: { run_id: "r2", worker_log: "hello", result: { summary: "done" }, truncated: false } };
const task = (t: TaskShow = TASK) => html(<TaskFull show={{ status: "ready", data: t }} log={LOG} onOpenPlan={() => {}} />);
const sections = (out: string) => [...out.matchAll(/<section aria-label="([^"]+)"[\s\S]*?aria-expanded="(true|false)"/g)].map((m) => [m[1], m[2]]);

test("AC-17: task panel: every section open except Worker log; Plan section lists every sibling with the current marked", () => {
  const out = task();
  const s = sections(out);
  expect(s.map((x) => x[0])).toEqual(["Description", "Plan · EFK self-improvement", "Dependencies", "Runs", "Result", "Worker log"]);
  for (const [name, open] of s) expect(open).toBe(name === "Worker log" ? "false" : "true");
  const plan = out.match(/<section aria-label="Plan[\s\S]*?<\/section>/)![0];
  for (const id of ["self.t100", "self.t101", "self.t102"]) expect(plan).toContain(id);
  expect(plan.match(/aria-current="true"/g)?.length).toBe(1);
  expect(plan).toMatch(/aria-current="true"[\s\S]*?self\.t101/);
  expect(text(plan)).toContain("Not queued");
  expect(text(plan)).toContain("PASS · 0 blockers · 3 notes");
  expect(text(plan)).toContain("Read JSON only.");
  expect(plan).toContain(">Open plan<");
  const t = text(out);
  expect(t).toContain("Last error · PR_CONFLICT");
  expect(t).toContain("attempt 3");
  expect(t).toContain("Add a --json flag.");
  expect(t).toContain("self.t100");
  expect(t).toContain("m-1");
  expect(t).toContain("cached: 1 gate");
  expect(out).not.toContain("hello"); // log closed by default
});
test("AC-17: no plan / old efk: Plan section says so; no invented description", () => {
  const { plan: _p, ...old } = TASK;
  const out = task(old);
  expect(text(out)).toContain("Not part of a plan");
  expect(out).not.toContain(">Open plan<");
  expect(out).not.toContain('aria-label="Description"');
  expect(html(<TaskFull show={{ status: "loading" }} log={{ status: "loading" }} onOpenPlan={() => {}} />)).toContain("Loading task");
  const noRuns = task({ ...TASK, runs: [] });
  expect(text(noRuns)).toContain("No runs yet.");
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
