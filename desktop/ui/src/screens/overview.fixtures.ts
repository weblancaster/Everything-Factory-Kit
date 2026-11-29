// Overview fixtures for tests and the browser preview (`#overview?state=<name>`).
import type { PlanShow, TaskShow } from "@/actions";
import { OFF_PATH_IDS, STAGE_IDS, type Overview, type OverviewActivity, type OverviewItem, type OverviewRecent, type OverviewResources } from "@/overview";

const DAYS = ["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"];
const item = (id: string, title: string, status: string, kind = "task", since: string | null = "2026-11-17T20:00:00Z"): OverviewItem => {
  // efk ≥ G1 tags task rows with their plan (`self.*` belong to plan self); effects carry their task's plan.
  const plan_id = kind === "task" && id.startsWith("self.") ? "self" : (kind === "effect" && id === "eff-9") || kind === "release" ? "self" : undefined;
  return plan_id ? { id, kind, title, status, since, plan_id } : { id, kind, title, status, since };
};

export const LONG_UNICODE = "feat(ui): 日本語のタイトル — émoji 🚀 très long titre qui déborde sûrement de la carte, ünïcödé ✓ and more words to overflow";

const RECENT: OverviewRecent[] = [
  { id: "self.t104", title: "feat(desktop): design tokens and drift guard", status: "released", plan_id: "self", at: "2026-11-17T23:47:00Z", pr: 341 },
  { id: "self.t103", title: "fix(daemon): release claim on worker exit", status: "released", plan_id: "self", at: "2026-11-17T23:40:00Z", pr: 340 },
  { id: "self.t102", title: "fix(review): plan-review response parsing", status: "verified_pass", plan_id: "self", at: "2026-11-17T23:29:00Z", pr: 339 },
  { id: "self.t101", title: "feat(cli): factories --json for desktop", status: "blocked_human", plan_id: "self", at: "2026-11-17T23:10:00Z", pr: null },
  { id: "site.t12", title: "docs(site): pricing copy for teams", status: "released", plan_id: "site", at: "2026-11-17T23:00:00Z", pr: 337 },
  { id: "self.t100", title: "feat(cli): guide --harness output", status: "submitted", plan_id: "self", at: "2026-11-17T22:53:00Z", pr: null },
  { id: "self.t99", title: "feat(cli): watch command event stream", status: "claimed", plan_id: "self", at: "2026-11-17T22:40:00Z", pr: null },
  { id: "self.t98", title: "test(e2e): sidecar boot smoke test", status: "verified_fail", plan_id: "self", at: "2026-11-17T22:30:00Z", pr: null },
  { id: "self.t97", title: "fix(board): stale task counts after retry", status: "queued", plan_id: "self", at: "2026-11-17T22:10:00Z", pr: null },
  { id: "self.t96", title: "chore: bump deps", status: "cancelled", plan_id: "self", at: "2026-11-17T21:00:00Z", pr: null },
];

const act = (at: string, kind: OverviewActivity["kind"], type: string, ref: string, title: string, detail = ""): OverviewActivity => ({ at, kind, type, ref, title, detail });

/** Newest first, every kind (R2-4). */
const ACTIVITY: OverviewActivity[] = [
  act("2026-11-17T23:47:00Z", "effect", "effect_executed", "eff-8", "Merge PR #341", "git.merge_pr"),
  { ...act("2026-11-17T23:45:00Z", "task", "verified_pass", "self.t102", "fix(review): plan-review response parsing"), plan_id: "self" },
  { ...act("2026-11-17T23:40:00Z", "plan", "plan_approved", "self", "EFK self-improvement"), plan_id: "self" },
  act("2026-11-17T23:35:00Z", "effect", "effect_proposed", "eff-9", "Merge PR #339", "git.merge_pr"),
  act("2026-11-17T23:10:00Z", "task", "blocked_human", "self.t101", "feat(cli): factories --json for desktop"),
  { ...act("2026-11-17T23:00:00Z", "improve", "candidate_proposed", "cand-1", "Tighten review prompt"), plan_id: "self" },
  act("2026-11-17T22:50:00Z", "factory", "config_applied", "config", "limits.max_workers 2 → 4"),
  act("2026-11-17T22:40:00Z", "effect", "effect_executed", "eff-7", "Write release notes", "fs.write"),
  act("2026-11-17T22:30:00Z", "task", "submitted", "self.t105", "feat(desktop): activity feed chips"),
  act("2026-11-17T22:00:00Z", "factory", "killswitch_released", "killswitch", "Killswitch released"),
];

/** A fresh daemon resource sample (plan: sidebar factory resources). */
export const RESOURCES: OverviewResources = {
  sampled_at: "2026-11-17T23:51:20Z", cpu_pct: 3.4, mem_bytes: 431996928, processes: 7, workspaces_bytes: 1861306100, workspaces_sampled_at: "2026-11-17T23:50:30Z",
};
const NO_SAMPLE: OverviewResources = { sampled_at: null, cpu_pct: null, mem_bytes: null, processes: null, workspaces_bytes: null, workspaces_sampled_at: null };

export const FULL: Overview = {
  v: 1,
  generated_at: "2026-11-17T23:51:26Z",
  window_days: 7,
  stages: [
    { id: "planning", count: 4, task_count: 1, items: [item("desktop-logs", "desktop-logs", "draft", "plan"), item("billing", "billing", "reviewed", "plan"), item("ops.review", "Review plan ops", "queued")] },
    { id: "queued", count: 6, task_count: 6, items: [item("self.t110", "Sidecar health check", "queued"), item("self.t111", "Port reassign", "queued"), item("self.t97", "fix(board): stale task counts after retry", "queued")] },
    { id: "building", count: 3, task_count: 3, items: [item("self.t104b", "Design tokens", "claimed"), item("self.t107", "Watch event stream", "claimed"), item("self.t99", "feat(cli): watch command event stream", "claimed")] },
    { id: "verifying", count: 2, task_count: 2, items: [item("self.t103b", "Claim release on exit", "submitted"), item("self.t106", "Guide harness output", "submitted")] },
    { id: "passed", count: 6, task_count: 6, items: [
      { ...item("self.t102", "fix(review): plan-review response parsing", "verified_pass"), evidence: { gates_passed: true, merges_clean: true, overlaps: ["self.t105"], base: "main", head_sha: "a41c9e2d7b3f", checked_at: "2026-11-17T23:49:00Z" } },
      { ...item("self.t105", "feat(desktop): activity feed chips", "verified_pass"), evidence: { gates_passed: true, merges_clean: null, overlaps: [], base: null, head_sha: "b52d0f1e8c4a", checked_at: null } },
    ] },
    { id: "released", count: 15, task_count: 15, items: [item("self.t104", "feat(desktop): design tokens and drift guard", "released")] },
  ],
  off_path: [
    { id: "needs_you", count: 4, task_count: 2, items: [{ ...item("self.t101", "feat(cli): factories --json for desktop", "blocked_human"), stage: "passed" }, item("plan:billing", "Approve plan billing", "approval", "plan"), { ...item("eff-9", "Merge PR #339", "effect", "effect"), task_id: "self.t102" }, item("release:self.t105", "feat(desktop): activity feed chips", "verified_pass", "release")] },
    { id: "retrying", count: 1, task_count: 1, items: [{ ...item("self.t98", "test(e2e): sidecar boot smoke test", "verified_fail"), stage: "verifying" }] },
    { id: "blocked", count: 0, task_count: 0, items: [] },
    { id: "cancelled", count: 2, task_count: 1, items: [item("self.t96", "chore: bump deps", "cancelled")] },
  ],
  metrics: {
    in_flight: 17,
    released_window: 15,
    released_total: 212,
    pass_rate: 92.4,
    throughput_per_hour: 0.6,
    oldest_queued_s: 240,
    series: {
      in_flight: [12, 14, 11, 15, 18, 16, 17],
      released: [1, 3, 2, 2, 4, 1, 2],
      pass_rate: [88, 85, 91, 86, 93, 92, 92.4],
      throughput: [0.1, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
    },
    deltas: { in_flight: 5, released: 1, pass_rate: 4.4, throughput: 0.5 },
    series_days: DAYS,
  },
  recent: RECENT,
  activity: ACTIVITY,
  daemon: { installed: true, label: "dev.efk.daemon", running: true, resources: RESOURCES },
  autonomy: { plans: ["self"] },
  plans: { self: { title: "EFK self-improvement", status: "approved" } },
};

/** Preview `task show` for self.t101 (efk ≥ G2 `plan` object). */
export const PREVIEW_TASK_SHOW: TaskShow = {
  id: "self.t101", status: "blocked_human", attempt: 2, last_error: "PR_CONFLICT",
  runs: [
    { run_id: "r-a1", started_at: "2026-11-17T22:41:00Z", outcome: "verified_fail" },
    { run_id: "r-a2", started_at: "2026-11-17T23:02:00Z", outcome: "blocked_human" },
  ],
  plan: {
    id: "self", title: "EFK self-improvement", status: "approved", tier: "REVIEWED", context: "Improve efk itself; the desktop reads JSON only.",
    review: { verdict: "PASS", blocker_count: 0, note_count: 2 },
    tasks: { t100: "submitted", t101: "blocked_human", t102: "verified_pass" },
    task_list: [
      { id: "t100", role: "builder", description: "feat(cli): guide --harness output" },
      { id: "t101", role: "builder", description: "feat(cli): factories --json for desktop", depends_on: ["self.t100"] },
      { id: "t102", role: "builder", description: "fix(review): plan-review response parsing" },
    ],
  },
};

/** Preview `plan show` for plan self (efk ≥ G3 notes + revision). */
export const PREVIEW_PLAN_SHOW: PlanShow = {
  title: "EFK self-improvement", status: "approved", revision: 2,
  plan: { id: "self", tier: "REVIEWED", context: "Improve efk itself; the desktop reads JSON only.", tasks: PREVIEW_TASK_SHOW.plan!.task_list! },
  tasks: PREVIEW_TASK_SHOW.plan!.tasks, review: { verdict: "PASS", blocker_count: 0, note_count: 2 },
  notes: [{ id: "N1", text: "Name the JSON schema version." }, { id: "N2", text: "Add a golden test for the empty registry." }],
};

/** Fixture stand-in for pending rows: overview item id → pending task_id (live ids are "effect:<id>"). */
export const PREVIEW_PENDING_TASK: Record<string, string> = { "eff-9": "self.t102" };

/** Older efk binary: no activity, autonomy, daemon.running or evidence. */
export const LEGACY: Overview = (() => {
  const { activity: _a, autonomy: _b, plans: _p, ...rest } = FULL;
  return {
    ...rest,
    stages: FULL.stages.map((s) => ({ ...s, items: s.items.map(({ evidence: _e, plan_id: _q, ...i }) => i) })),
    off_path: FULL.off_path.map((b) => ({ ...b, items: b.items.map(({ plan_id: _q, stage: _s, task_id: _t, ...i }) => i) })),
    daemon: { installed: true, label: "dev.efk.daemon" },
  };
})();

export const EMPTY: Overview = {
  v: 1,
  generated_at: "2026-11-17T23:51:26Z",
  window_days: 7,
  stages: STAGE_IDS.map((id) => ({ id, count: 0, task_count: 0, items: [] })),
  off_path: OFF_PATH_IDS.map((id) => ({ id, count: 0, task_count: 0, items: [] })),
  metrics: {
    in_flight: 0, released_window: 0, released_total: 0, pass_rate: null, throughput_per_hour: 0, oldest_queued_s: null,
    series: { in_flight: [0, 0, 0, 0, 0, 0, 0], released: [0, 0, 0, 0, 0, 0, 0], pass_rate: [null, null, null, null, null, null, null], throughput: [0, 0, 0, 0, 0, 0, 0] },
    deltas: { in_flight: 0, released: 0, pass_rate: null, throughput: 0 },
    series_days: DAYS,
  },
  recent: [],
  daemon: { installed: false, label: "dev.efk.daemon" },
};

/** Null metrics, gaps in series, huge counts, one recent task with a long unicode title. */
export const PARTIAL: Overview = {
  ...FULL,
  stages: FULL.stages.map((s) => (s.id === "queued" ? { ...s, count: 1234567, task_count: 1234567 } : s)),
  metrics: {
    ...FULL.metrics,
    in_flight: 1234590,
    pass_rate: null,
    series: { ...FULL.metrics.series, in_flight: [1200000, 1210000, 1234590, 1234590, 1234590, 1234590, 1234590], pass_rate: [80, null, 90, null, null, 70, null] },
    deltas: { ...FULL.metrics.deltas, in_flight: 34590, pass_rate: null },
  },
  recent: [{ ...RECENT[0], title: LONG_UNICODE, pr: 123456 }],
};

/** Work in flight, nothing waiting on a human. */
export const CLEAR: Overview = {
  ...FULL,
  off_path: FULL.off_path.map((b) => (b.id === "needs_you" ? { ...b, count: 0, task_count: 0, items: [] } : b)),
};

/** Preview states of the sidebar Resources group (`#<view>?state=<name>`); `full` is the fresh sample. */
export const RESOURCE_STATES = ["resmeasuring", "resstale", "resstopped", "resnone"] as const;
export function resourcesFixture(state: (typeof RESOURCE_STATES)[number]): Overview {
  const stale: OverviewResources = { ...RESOURCES, sampled_at: "2026-11-17T23:40:00Z", cpu_pct: null, mem_bytes: null, processes: null };
  const daemon = {
    // The daemon's first sample: written just now with the workspace walk, no CPU window yet.
    resmeasuring: { running: true, resources: { ...RESOURCES, sampled_at: new Date().toISOString(), workspaces_sampled_at: new Date().toISOString(), cpu_pct: null, mem_bytes: null, processes: null } },
    resstale: { running: true, resources: stale },
    resstopped: { running: false, resources: stale },
    resnone: { running: false, resources: NO_SAMPLE },
  }[state];
  return { ...FULL, daemon: { ...FULL.daemon, ...daemon } };
}
