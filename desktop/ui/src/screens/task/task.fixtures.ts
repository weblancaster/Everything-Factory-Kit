// Preview fixtures for the task view: one TaskLive per `#inbox?state=task<name>` (efk ≥ stage timeline).
import type { TaskLog, TaskRun, TaskShow } from "@/actions";
import { PREVIEW_TASK_SHOW } from "../overview.fixtures";
import { staticTaskLive, type TaskLive } from "./useTaskLive";

const NOW = "2026-11-17T20:16:30Z";
const GATES = ["build", "docs-check", "e2e", "lint", "test"];
const ev = (type: string, at: string, run_id?: string) => ({ type, at, ...(run_id ? { run_id } : {}) });
const run = (run_id: string, started_at: string, over: Partial<TaskRun> = {}): TaskRun => ({
  run_id, started_at, outcome: "claimed", harness: "claude-code", model: "claude-sonnet-5.5", usage_source: "harness", input_tokens: 918433, output_tokens: 12034, cost_usd: 1.84, ...over,
});
const base: TaskShow = { id: "self.t101", status: "queued", attempt: 0, last_error: "", runs: [], role: "builder", stage: "PRODUCE", plan: PREVIEW_TASK_SHOW.plan, events: [ev("task_queued", "2026-11-17T20:00:00Z")] };

const WORKER = [
  "● Reading internal/cli/factories.go",
  "● Plan: add --json to `efk factories`, reuse the shared encoder from t100",
  "● Edit internal/cli/factories.go (+48 −6)",
  "● Edit internal/cli/factories_test.go (+71)",
  "● Bash go test ./internal/cli -run TestFactories",
  "  ok  github.com/weblancaster/Everything-Factory-Kit/internal/cli  1.92s",
  "● Edit docs/reference.md (+12)",
  "● Committing: feat(cli): factories --json for desktop",
].join("\n");
const RESULT = { title: "feat(cli): factories --json for desktop", summary: "`efk factories --json` prints the registry the desktop reads: id, root, status and the reason a row is unusable. Reuses the encoder from t100; reference.md documents the shape.", branch: "efk/self.t101", artifacts: [] };
const LIVE_GATES = [
  "== gate build", "go build ./...",
  "== gate docs-check", "docs: 41 files, 0 broken links",
  "== gate e2e", "=== RUN   TestE2E/desktop", "--- PASS: TestE2E/desktop (14.2s)", "=== RUN   TestE2E/cli",
].join("\n");
const FAIL_RECEIPT = [
  "== gate build", "go build ./...",
  "== gate docs-check", "docs: 41 files, 0 broken links",
  "== gate e2e", "PASS (31.0s)",
  "== gate lint", "internal/cli/factories.go:88:2: ineffectual assignment to err (ineffassign)", "make: *** [Makefile:88: lint] Error 1",
  "== gate test", "ok  	github.com/weblancaster/Everything-Factory-Kit/internal/cli	41.3s",
].join("\n");
const PASS_RECEIPT = FAIL_RECEIPT.replace("docs: 41 files, 0 broken links", "cached (source run r-9)").replace("internal/cli/factories.go:88:2: ineffectual assignment to err (ineffassign)\nmake: *** [Makefile:88: lint] Error 1", "0 issues.");
const log = (run_id: string, over: Partial<TaskLog> = {}): TaskLog => ({ run_id, worker_log: WORKER, result: RESULT, truncated: false, gate_log: null, gate_log_live: null, ...over });

const claimedR1 = [ev("task_queued", "2026-11-17T20:00:00Z"), ev("claimed", "2026-11-17T20:03:00Z", "r-a1")];
const submittedR1 = [...claimedR1, ev("submitted", "2026-11-17T20:11:41Z", "r-a1")];
const failCodes = { build: 0, "docs-check": 0, e2e: 0, lint: 2, test: 0 };
const passCodes = { build: 0, "docs-check": 0, e2e: 0, lint: 0, test: 0 };

const SHOWS: Record<string, [TaskShow, Record<string, TaskLog>]> = {
  taskqueued: [{ ...base }, {}],
  taskbuilding: [{ ...base, status: "claimed", attempt: 1, runs: [run("r-a1", "2026-11-17T20:03:00Z")], events: claimedR1 }, { "r-a1": log("r-a1", { result: null }) }],
  taskverifying: [
    { ...base, status: "submitted", attempt: 1, runs: [run("r-a1", "2026-11-17T20:03:00Z", { outcome: "submitted" })], events: submittedR1 },
    { "r-a1": log("r-a1", { gate_log_live: LIVE_GATES, gate_live: { current: "e2e", codes: { build: 0, "docs-check": 0 } } }) },
  ],
  taskfailed: [
    { ...base, status: "verified_fail", attempt: 1, last_error: "GATE_FAILED", runs: [run("r-a1", "2026-11-17T20:03:00Z", { outcome: "verified_fail", gate_codes: failCodes, gate_log_sha256: "ab12" })], events: [...submittedR1, ev("verified_fail", "2026-11-17T20:15:02Z", "r-a1")] },
    { "r-a1": log("r-a1", { gate_log: FAIL_RECEIPT, gate_codes: failCodes }) },
  ],
  taskretry: [
    {
      ...base, status: "claimed", attempt: 2, last_error: "GATE_FAILED",
      runs: [run("r-a1", "2026-11-17T19:40:00Z", { outcome: "requeued", gate_codes: failCodes }), run("r-a2", "2026-11-17T20:09:00Z")],
      events: [ev("task_queued", "2026-11-17T19:38:00Z"), ev("claimed", "2026-11-17T19:40:00Z", "r-a1"), ev("submitted", "2026-11-17T19:52:00Z", "r-a1"), ev("verified_fail", "2026-11-17T19:55:00Z", "r-a1"), ev("requeued", "2026-11-17T19:55:01Z", "r-a1"), ev("claimed", "2026-11-17T20:09:00Z", "r-a2")],
    },
    { "r-a1": log("r-a1", { gate_log: FAIL_RECEIPT, gate_codes: failCodes }), "r-a2": log("r-a2", { result: null }) },
  ],
  taskpassed: [
    {
      ...base, status: "verified_pass", attempt: 1, pr: 341, verified_sha: "9f2c41d0a7be55e1", merge: { base: "main", clean: true, changed_files: ["docs/reference.md", "internal/cli/factories.go", "internal/cli/factories_test.go"] },
      runs: [run("r-a1", "2026-11-17T20:03:00Z", { outcome: "verified_pass", gate_codes: passCodes, gate_cached: { "docs-check": "r-9" } })],
      events: [...submittedR1, ev("verified_pass", "2026-11-17T20:14:41Z", "r-a1")],
    },
    { "r-a1": log("r-a1", { gate_log: PASS_RECEIPT, gate_codes: passCodes }) },
  ],
  taskreleased: [
    {
      ...base, status: "released", attempt: 1, pr: 341, released_base: "main", released_at: "2026-11-17T20:16:02Z", verified_sha: "9f2c41d0a7be55e1", merge: { base: "main", clean: true, changed_files: ["docs/reference.md", "internal/cli/factories.go", "internal/cli/factories_test.go"] },
      runs: [run("r-a1", "2026-11-17T20:03:00Z", { outcome: "verified_pass", gate_codes: passCodes, harness: "hermes", tools: { terminal: 13, read_file: 4, skill_view: 2, patch: 2 }, skills: ["efk-repo-dev", "ship-it"], activity_source: "hermes-session" })],
      events: [...submittedR1, ev("verified_pass", "2026-11-17T20:14:41Z", "r-a1")],
    },
    { "r-a1": log("r-a1") },
  ],
};

/** `#inbox?state=<name>` → the task view's fixture, or null for any other state. */
export function previewTaskLive(state: string): TaskLive | null {
  const f = SHOWS[state];
  if (!f) return null;
  const [show, logs] = f;
  const plan = show.plan && { ...show.plan, tasks: { ...show.plan.tasks, t101: show.status } };
  return staticTaskLive({ ...show, plan }, logs, GATES, NOW);
}

export const PREVIEW_TASK_STATES = Object.keys(SHOWS);
