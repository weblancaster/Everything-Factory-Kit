// Quick facts for the task page's right card: who ran it, what it used and cost, how long it worked and
// waited, what it delivered. Pure: every value comes from `task show`, the latest run's `task log` and `now`.
import type { TaskLog, TaskRun, TaskShow } from "./actions";
import { lastAt, RELEASE_CODES, REQUEUES, runWork, taskKind, taskWork } from "./lifecycle";
import { fmtDuration, spanMs } from "./time";

export type FactRow = { label: string; value: string };
export type FactGroup = { title: string; rows: FactRow[] };

const hasUsage = (r: TaskRun) => r.usage_source === "harness" || r.usage_source === "result";
const recorded = (r: TaskRun) => r.activity_source !== undefined;
const num = (v: number) => v.toLocaleString("en-US");
const runs = (k: number) => `${k} run${k === 1 ? "" : "s"}`;
const money = (v: number) => (v > 0 && v < 0.01 ? "<$0.01 est." : `$${v.toFixed(2)} est.`);
const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);

export function tokens(all: TaskRun[]): string {
  const u = all.filter(hasUsage);
  if (u.length === 0) return "Not reported";
  const miss = all.length - u.length;
  return [`${num(sum(u.map((r) => r.input_tokens ?? 0)))} in · ${num(sum(u.map((r) => r.output_tokens ?? 0)))} out`, miss ? `${runs(miss)} not reported` : ""].filter(Boolean).join(" · ");
}

export function cost(all: TaskRun[]): string {
  const u = all.filter(hasUsage);
  if (u.length === 0) return "Not reported";
  const priced = u.filter((r) => typeof r.cost_usd === "number");
  if (priced.length === 0) return "Unavailable";
  const unpriced = u.length - priced.length;
  return [money(sum(priced.map((r) => r.cost_usd ?? 0))), unpriced ? `${runs(unpriced)} unpriced` : ""].filter(Boolean).join(" · ");
}

function notRecorded(all: TaskRun[]): string {
  const hs = [...new Set(all.map((r) => r.harness).filter((h): h is string => !!h))];
  return hs.length ? `Not recorded for ${hs.join(", ")}` : "Not recorded";
}

function suffixes(all: TaskRun[], rec: TaskRun[]): string[] {
  const miss = all.length - rec.length;
  return [miss ? `${runs(miss)} not recorded` : "", rec.some((r) => r.activity_partial) ? "partial" : ""].filter(Boolean);
}

function tools(all: TaskRun[]): string {
  const rec = all.filter(recorded);
  if (rec.length === 0) return notRecorded(all);
  const by: Record<string, number> = {};
  for (const r of rec) for (const [k, v] of Object.entries(r.tools ?? {})) by[k] = (by[k] ?? 0) + v;
  const sorted = Object.entries(by).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const head = sorted.length === 0 ? ["None"] : sorted.slice(0, 5).map(([k, v]) => `${k} ${v}`);
  if (sorted.length > 5) head.push(`+${sorted.length - 5} more`);
  return [...head, ...suffixes(all, rec)].join(" · ");
}

function skills(all: TaskRun[]): string {
  const rec = all.filter(recorded);
  if (rec.length === 0) return notRecorded(all);
  const names = [...new Set(rec.flatMap((r) => r.skills ?? []))];
  return [...(names.length ? names : ["None used"]), ...suffixes(all, rec)].join(" · ");
}

function queued(t: TaskShow, now: string): number | null {
  const all = t.events ?? [];
  const spans: (number | null)[] = t.runs.map((r) => {
    const claimIdx = all.findIndex((e) => e.type === "claimed" && e.run_id === r.run_id);
    return claimIdx < 0 ? null : spanMs(lastAt(all.slice(0, claimIdx), REQUEUES), all[claimIdx].at);
  });
  if (t.status === "queued") spans.push(spanMs(lastAt(all, REQUEUES), now));
  const known = spans.filter((x): x is number => x !== null);
  return known.length ? known.reduce((a, x) => a + x, 0) : null;
}

/** Gates passed → released, or → now while it waits (passed, or parked at release), or → the cancel after it passed. Produce tasks only. */
function releasing(t: TaskShow, now: string): number | null {
  if (taskKind(t) !== "produce") return null;
  const evs = t.events ?? [];
  const passed = lastAt(evs, "verified_pass");
  if (!passed) return null;
  if (t.status === "released") return spanMs(passed, t.released_at);
  if (t.status === "verified_pass" || (t.status === "blocked_human" && RELEASE_CODES.has(t.last_error))) return spanMs(passed, now);
  const last = t.runs.at(-1);
  if (t.status === "cancelled" && last && runWork(t, last, now).verdictAt === passed) return spanMs(passed, lastAt(evs, "task_cancelled"));
  return null;
}

export function taskFacts(t: TaskShow, latestLog: TaskLog | null, now: string): FactGroup[] {
  const all = t.runs ?? [];
  const run: FactRow[] = [
    ...(t.role ? [{ label: "Role", value: t.role }] : []),
    ...(all.length === 0 ? [{ label: "Model", value: "Not started" }] : all.map((r, i) => ({ label: `Attempt ${i + 1}`, value: `${r.harness || "unknown harness"} · ${r.model || "unknown model"}` }))),
  ];
  const usage: FactRow[] = all.length === 0 ? [] : [
    { label: "Tokens", value: tokens(all) },
    { label: "Cost", value: cost(all) },
    { label: "Tools", value: tools(all) },
    { label: "Skills", value: skills(all) },
  ];
  const work = taskWork(t, now);
  const q = queued(t, now);
  const rel = releasing(t, now);
  const time: FactRow[] = [
    ...(work.total !== null ? [{ label: "Working", value: fmtDuration(work.total) }] : []),
    ...(work.build !== null ? [{ label: "Building", value: fmtDuration(work.build) }] : []),
    ...(work.verify !== null ? [{ label: "Verifying", value: fmtDuration(work.verify) }] : []),
    ...(q !== null ? [{ label: "Queued", value: fmtDuration(q) }] : []),
    ...(rel !== null ? [{ label: "Waiting for release", value: fmtDuration(rel) }] : []),
    { label: "Attempts", value: String(all.length) },
  ];
  const result = latestLog?.result && typeof latestLog.result === "object" ? (latestLog.result as Record<string, unknown>) : {};
  const codes = all.at(-1)?.gate_codes;
  const base = t.released_base ?? t.merge?.base;
  const delivery: FactRow[] = [
    ...(typeof result.branch === "string" && result.branch ? [{ label: "Branch", value: result.branch }] : []),
    ...(t.pr ? [{ label: "PR", value: `#${t.pr}` }] : []),
    ...(t.verified_sha ? [{ label: "Verified", value: t.verified_sha.slice(0, 12) }] : []),
    ...(base ? [{ label: "Base", value: base }] : []),
    ...(t.merge?.changed_files ? [{ label: "Changed files", value: String(t.merge.changed_files.length) }] : []),
    ...(codes ? [{ label: "Gates", value: `${Object.values(codes).filter((c) => c === 0).length} of ${Object.keys(codes).length} passed` }] : []),
  ];
  const groups: FactGroup[] = [
    { title: "Run", rows: run },
    { title: "Usage", rows: usage },
    { title: "Time", rows: time },
    { title: "Delivery", rows: delivery },
  ];
  return groups.filter((g) => g.rows.length > 0);
}
