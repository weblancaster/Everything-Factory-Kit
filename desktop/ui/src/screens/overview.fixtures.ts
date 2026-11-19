// Overview fixtures for tests and the browser preview (`#overview?state=<name>`).
import { OFF_PATH_IDS, STAGE_IDS, type Overview, type OverviewItem, type OverviewRecent } from "@/overview";

const DAYS = ["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"];
const item = (id: string, title: string, status: string, kind = "task", since: string | null = "2026-11-17T20:00:00Z"): OverviewItem => ({ id, kind, title, status, since });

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

export const FULL: Overview = {
  v: 1,
  generated_at: "2026-11-17T23:51:26Z",
  window_days: 7,
  stages: [
    { id: "planning", count: 4, task_count: 1, items: [item("desktop-logs", "desktop-logs", "draft", "plan"), item("billing", "billing", "reviewed", "plan"), item("ops.review", "Review plan ops", "queued")] },
    { id: "queued", count: 6, task_count: 6, items: [item("self.t110", "Sidecar health check", "queued"), item("self.t111", "Port reassign", "queued"), item("self.t97", "fix(board): stale task counts after retry", "queued")] },
    { id: "building", count: 3, task_count: 3, items: [item("self.t104b", "Design tokens", "claimed"), item("self.t107", "Watch event stream", "claimed"), item("self.t99", "feat(cli): watch command event stream", "claimed")] },
    { id: "verifying", count: 2, task_count: 2, items: [item("self.t103b", "Claim release on exit", "submitted"), item("self.t106", "Guide harness output", "submitted")] },
    { id: "passed", count: 6, task_count: 6, items: [item("self.t102", "fix(review): plan-review response parsing", "verified_pass")] },
    { id: "released", count: 15, task_count: 15, items: [item("self.t104", "feat(desktop): design tokens and drift guard", "released")] },
  ],
  off_path: [
    { id: "needs_you", count: 3, task_count: 1, items: [item("self.t101", "feat(cli): factories --json for desktop", "blocked_human"), item("plan:billing", "Approve plan billing", "approval", "plan"), item("eff-9", "Merge PR #339", "effect", "effect")] },
    { id: "retrying", count: 1, task_count: 1, items: [item("self.t98", "test(e2e): sidecar boot smoke test", "verified_fail")] },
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
  daemon: { installed: true, label: "dev.efk.daemon" },
};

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
