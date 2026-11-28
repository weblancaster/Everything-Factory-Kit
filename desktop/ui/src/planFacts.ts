// Quick facts for the plan page's right card: the plan, its review, its tasks' states, and how long planning
// worked and waited. Pure: every value comes from `plan show`, the planner and review tasks, and `now`.
import type { PlanShow, TaskShow } from "./actions";
import { taskWork } from "./lifecycle";
import { approvalWaitMs, planTaskRows } from "./planLifecycle";
import { cost, tokens, type FactGroup, type FactRow } from "./taskFacts";
import { fmtDuration } from "./time";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const row = (label: string, ms: number | null): FactRow[] => (ms === null ? [] : [{ label, value: fmtDuration(ms) }]);

export function planFacts(p: PlanShow, planner: TaskShow | null, review: TaskShow | null, now: string): FactGroup[] {
  const plan: FactRow[] = [
    { label: "Status", value: cap(p.status || "draft") },
    ...(p.plan.tier ? [{ label: "Tier", value: p.plan.tier }] : []),
    ...(p.revision ? [{ label: "Revision", value: String(p.revision) }] : []),
    ...(p.origin === "planner" ? [{ label: "Written by", value: "Planner" }] : []),
    ...(p.status === "approved" ? [{ label: "Release", value: p.autonomous ? "Automatic" : "By you" }] : []),
  ];
  const r = p.review;
  const reviewRows: FactRow[] = r
    ? [{ label: "Verdict", value: r.verdict ?? "Pending" }, { label: "Blockers", value: String(r.blocker_count ?? 0) }, { label: "Notes", value: String(r.note_count ?? 0) }]
    : [{ label: "Verdict", value: p.status === "approved" || p.status === "rejected" ? "No review" : "Not reviewed yet" }];
  const rows = planTaskRows(p);
  const released = rows.filter((x) => x.done).length;
  const counts = new Map<string, number>();
  for (const x of rows) if (!x.done) counts.set(x.label, (counts.get(x.label) ?? 0) + 1);
  const tasks: FactRow[] = rows.length === 0 ? [{ label: "Tasks", value: "None" }] : [{ label: "Released", value: `${released} of ${rows.length}` }, ...[...counts].map(([label, n]) => ({ label, value: String(n) }))];
  const draft = planner ? taskWork(planner, now).total : null;
  const check = review ? taskWork(review, now).total : null;
  const work = draft === null && check === null ? null : (draft ?? 0) + (check ?? 0);
  const time: FactRow[] = [...row("Working", work), ...row("Drafting", draft), ...row("Reviewing", check), ...row("Waiting for approval", approvalWaitMs(p, now))];
  const runs = [...(planner?.runs ?? []), ...(review?.runs ?? [])];
  const usage: FactRow[] = runs.some((x) => x.usage_source === "harness" || x.usage_source === "result") ? [{ label: "Tokens", value: tokens(runs) }, { label: "Cost", value: cost(runs) }] : [];
  const groups: FactGroup[] = [
    { title: "Plan", rows: plan },
    { title: "Review", rows: reviewRows },
    { title: "Tasks", rows: tasks },
    { title: "Time", rows: time },
    { title: "Planning usage", rows: usage },
  ];
  return groups.filter((g) => g.rows.length > 0);
}
