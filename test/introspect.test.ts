import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clusters, readRunFiles, runRows } from "../src/introspect";
import type { Envelope } from "../src/events";
import { cli, env, errCode, mkCtx } from "./helpers";

const writeEvents = (path: string, events: Envelope[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};

const ev = [
  env(1, "claimed", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", attempt: 1, harness: "pi-build", model: "m" }),
  env(2, "submitted", { run_id: "p.build-a1", task_id: "p.build", duration_ms: 1000 }),
  env(3, "verified_fail", { run_id: "p.build-a1", task_id: "p.build", error_code: null }),
  env(4, "claimed", { run_id: "p.build-a2", task_id: "p.build", plan_id: "p", attempt: 2, harness: "pi-build", model: "m" }),
  env(5, "submitted", { run_id: "p.build-a2", task_id: "p.build", duration_ms: 3000 }),
  env(6, "verified_pass", { run_id: "p.build-a2", task_id: "p.build" }),
];
const files = {
  "p.build-a1": { capsule: 100, worker_log: 50, failed_checks: ["pr-gates"], failed_criteria: ["AC-2"] },
  "p.build-a2": { capsule: 120, worker_log: 70, failed_checks: [], failed_criteria: [] },
};

describe("introspect", () => {
  test("AC-1: one row per run with outcome, duration, sizes", () => {
    expect(runRows(ev, files)).toEqual([
      {
        run_id: "p.build-a1",
        task_id: "p.build",
        plan_id: "p",
        attempt: 1,
        claimed_ts: "2024-01-01T00:00:01.000Z",
        harness: "pi-build",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1000,
        capsule_bytes: 100,
        worker_log_bytes: 50,
        failed_checks: ["pr-gates"],
        failed_criteria: ["AC-2"],
        error_code: null,
      },
      {
        run_id: "p.build-a2",
        task_id: "p.build",
        plan_id: "p",
        attempt: 2,
        claimed_ts: "2024-01-01T00:00:04.000Z",
        harness: "pi-build",
        model: "m",
        outcome: "verified_pass",
        duration_ms: 3000,
        capsule_bytes: 120,
        worker_log_bytes: 70,
        failed_checks: [],
        failed_criteria: [],
        error_code: null,
      },
    ]);
  });

  test("AC-2: clusters failures by check / criterion / error code, most frequent first", () => {
    expect(clusters(runRows(ev, files))).toEqual([
      { key: "check:pr-gates", count: 1, runs: ["p.build-a1"] },
      { key: "criterion:AC-2", count: 1, runs: ["p.build-a1"] },
    ]);
  });

  test("AC-2b: dedupes ids per run and includes error/outcome keys with count-desc ordering", () => {
    const rows = [
      {
        run_id: "r1",
        task_id: "t",
        plan_id: "p",
        attempt: 1,
        claimed_ts: "2024-01-01T00:00:01.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates", "pr-gates"],
        failed_criteria: ["AC-1", "AC-1"],
        error_code: "USAGE",
      },
      {
        run_id: "r2",
        task_id: "t",
        plan_id: "p",
        attempt: 2,
        claimed_ts: "2024-01-01T00:00:02.000Z",
        harness: "h",
        model: "m",
        outcome: "review_failed",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        error_code: null,
      },
      {
        run_id: "r3",
        task_id: "t",
        plan_id: "p",
        attempt: 3,
        claimed_ts: "2024-01-01T00:00:03.000Z",
        harness: "h",
        model: "m",
        outcome: "review_failed",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: [],
        failed_criteria: [],
        error_code: null,
      },
    ];

    expect(clusters(rows)).toEqual([
      { key: "check:pr-gates", count: 2, runs: ["r1", "r2"] },
      { key: "criterion:AC-1", count: 1, runs: ["r1"] },
      { key: "error:USAGE", count: 1, runs: ["r1"] },
      { key: "outcome:review_failed", count: 1, runs: ["r3"] },
    ]);
  });

  test("AC-3: rows carry claimed_ts so --since filters whole runs, never half a run", () => {
    expect(runRows(ev, files).filter((r) => r.claimed_ts >= "2024-01-01T00:00:04").map((r) => r.run_id)).toEqual(["p.build-a2"]);
  });

  test("AC-4: readRunFiles parses sizes/verdicts, skips non-dirs, tolerates corrupt verdicts, and handles missing runs dir", () => {
    const ctx = mkCtx();
    const runs = join(ctx.root, ".factory/runs");
    mkdirSync(join(runs, "r1"), { recursive: true });
    writeFileSync(join(runs, "r1/capsule.md"), "abc");
    writeFileSync(join(runs, "r1/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[{"id":"AC-1","score":0}]}');

    mkdirSync(join(runs, "r2"), { recursive: true });
    writeFileSync(join(runs, "r2/verdict.json"), "{oops");

    writeFileSync(join(runs, "README.txt"), "not a run dir");

    expect(readRunFiles(runs)).toEqual({
      r1: { capsule: 3, worker_log: 0, failed_checks: ["pr-gates"], failed_criteria: ["AC-1"] },
      r2: { capsule: 0, worker_log: 0, failed_checks: [], failed_criteria: [] },
    });

    expect(readRunFiles(join(ctx.root, ".factory/missing-runs"))).toEqual({});
  });

  test("AC-5: efk introspect supports fixtures/history/help and validates --since", async () => {
    const ctx = mkCtx();
    writeEvents(join(ctx.root, ".factory/events.jsonl"), ev);

    const base = await cli(ctx, "introspect");
    expect(base.code).toBe(0);
    expect((JSON.parse(base.out) as { runs: number }).runs).toBe(2);

    const sinceNoZone = await cli(ctx, "introspect", "--since", "2024-01-01T00:00:04");
    expect(sinceNoZone.code).toBe(0);
    expect((JSON.parse(sinceNoZone.out) as { runs: number }).runs).toBe(1);

    const since = await cli(ctx, "introspect", "--since", "2024-01-01T00:00:04Z");
    expect(since.code).toBe(0);
    expect((JSON.parse(since.out) as { runs: number }).runs).toBe(1);

    mkdirSync(join(ctx.root, "factory/history"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/history/index.txt"), "1 backups/a events=1\n");
    writeEvents(join(ctx.root, "backups/a/events.jsonl"), [
      env(1, "claimed", { run_id: "hist.build-a1", task_id: "hist.build", plan_id: "hist", attempt: 1, harness: "h", model: "m" }),
      env(2, "verified_fail", { run_id: "hist.build-a1", task_id: "hist.build", error_code: "E" }),
    ]);

    const withHistory = await cli(ctx, "introspect", "--history");
    expect(withHistory.code).toBe(0);
    expect((JSON.parse(withHistory.out) as { runs: number }).runs).toBe(3);

    const badSince = await cli(ctx, "introspect", "--since", "yesterday");
    expect(badSince.code).toBe(1);
    expect(errCode(badSince)).toBe("USAGE");

    const help = await cli(ctx, "--help");
    expect(help.code).toBe(0);
    expect(help.out).toContain("introspect [--since ISO] per-run metrics and failure clusters (read-only)");
  });

  test("AC-6: introspect module exports are available", () => {
    expect(typeof runRows).toBe("function");
    expect(typeof clusters).toBe("function");
    expect(typeof readRunFiles).toBe("function");
  });
});
