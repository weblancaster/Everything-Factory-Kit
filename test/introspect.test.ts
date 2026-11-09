import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clusters, readRunFiles, runRows, scorerClusters, type RunRow } from "../src/introspect";
import type { Envelope } from "../src/events";
import { cli, draft, env, errCode, mkCtx } from "./helpers";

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
        check_signatures: {},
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
        check_signatures: {},
        error_code: null,
      },
    ]);
  });

  test("AC-2: clusters failures by check / criterion / error code, most frequent first", () => {
    expect(clusters(runRows(ev, files))).toEqual([
      { key: "check:pr-gates: unknown", count: 1, runs: ["p.build-a1"], last_ts: "2024-01-01T00:00:01.000Z", stale: false },
      { key: "criterion:AC-2", count: 1, runs: ["p.build-a1"], last_ts: "2024-01-01T00:00:01.000Z", stale: false },
    ]);
  });

  test("AC-2b: dedupes ids per run and includes error/outcome keys with count-desc ordering", () => {
    const rows: RunRow[] = [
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
        check_signatures: {},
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
        check_signatures: { "pr-gates": "slow" },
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
        check_signatures: {},
        error_code: null,
      },
    ];

    expect(clusters(rows)).toEqual([
      { key: "check:pr-gates: slow", count: 1, runs: ["r2"], last_ts: "2024-01-01T00:00:02.000Z", stale: false },
      { key: "check:pr-gates: unknown", count: 1, runs: ["r1"], last_ts: "2024-01-01T00:00:01.000Z", stale: false },
      { key: "criterion:AC-1", count: 1, runs: ["r1"], last_ts: "2024-01-01T00:00:01.000Z", stale: false },
      { key: "error:USAGE", count: 1, runs: ["r1"], last_ts: "2024-01-01T00:00:01.000Z", stale: false },
      { key: "outcome:review_failed", count: 1, runs: ["r3"], last_ts: "2024-01-01T00:00:03.000Z", stale: false },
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
      r1: { capsule: 3, worker_log: 0, failed_checks: ["pr-gates"], failed_criteria: ["AC-1"], check_signatures: { "pr-gates": "unknown" } },
      r2: { capsule: 0, worker_log: 0, failed_checks: [], failed_criteria: [], check_signatures: {} },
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
    expect(help.out).toContain("introspect [--since ISO] [--all]  per-run metrics and failure clusters (read-only; --all keeps stale clusters)");
  });

  test("AC-6: introspect module exports are available", () => {
    expect(typeof runRows).toBe("function");
    expect(typeof clusters).toBe("function");
    expect(typeof scorerClusters).toBe("function");
    expect(typeof readRunFiles).toBe("function");
  });

  test("AC-8: scorer clusters require 2+ flagged runs", () => {
    const one = scorerClusters([
      env(1, "scored", { scorer_id: "generic-padding", run_id: "p.build-a1", flagged: true }),
    ]);
    expect(one).toEqual([]);

    const two = scorerClusters([
      env(1, "scored", { scorer_id: "generic-padding", run_id: "p.build-a1", flagged: true }),
      env(2, "scored", { scorer_id: "generic-padding", run_id: "p.build-a2", flagged: true }),
      env(3, "scored", { scorer_id: "generic-padding", run_id: "p.build-a2", flagged: true }),
      env(4, "scored", { scorer_id: "generic-padding", run_id: "p.build-a3", flagged: false }),
    ]);
    expect(two).toEqual([
      { key: "scorer:generic-padding", count: 2, runs: ["p.build-a1", "p.build-a2"], last_ts: "2024-01-01T00:00:03.000Z", stale: false },
    ]);
  });

  test("AC-d1: Unhandled-error line beats (fail)", () => {
    const ctx = mkCtx();
    const runDir = join(ctx.root, ".factory/runs/r1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    writeFileSync(join(runDir, "pr-gates.log"), ["(pass) a", "(fail) s > t [874.69ms]", "# Unhandled error between tests", "----", "1 | x", "TypeError: boom"].join("\n"));

    expect(readRunFiles(join(ctx.root, ".factory/runs")).r1?.check_signatures?.["pr-gates"]).toBe("TypeError: boom");
  });

  test("AC-d2: (fail) strip/error fallback/unknown and line normalization", () => {
    const ctx = mkCtx();
    const runs = join(ctx.root, ".factory/runs");

    mkdirSync(join(runs, "r1"), { recursive: true });
    writeFileSync(join(runs, "r1/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    writeFileSync(join(runs, "r1/pr-gates.log"), `(fail) \x1b[31mfoo|bar ${"x".repeat(130)} [12.34ms]\r\n`);

    mkdirSync(join(runs, "r2"), { recursive: true });
    writeFileSync(join(runs, "r2/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    writeFileSync(join(runs, "r2/pr-gates.log"), "RuntimeError: bad|pipe\r\n");

    mkdirSync(join(runs, "r3"), { recursive: true });
    writeFileSync(join(runs, "r3/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    writeFileSync(join(runs, "r3/pr-gates.log"), "(pass) only\n");

    mkdirSync(join(runs, "r4"), { recursive: true });
    writeFileSync(join(runs, "r4/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');

    mkdirSync(join(runs, "r5"), { recursive: true });
    writeFileSync(join(runs, "r5/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    mkdirSync(join(runs, "r5/pr-gates.log"), { recursive: true });

    const parsed = readRunFiles(runs);
    expect(parsed.r1?.check_signatures?.["pr-gates"]).toBe((`foo/bar ${"x".repeat(130)}`).slice(0, 120));
    expect(parsed.r2?.check_signatures?.["pr-gates"]).toBe("RuntimeError: bad/pipe");
    expect(parsed.r3?.check_signatures?.["pr-gates"]).toBe("unknown");
    expect(parsed.r4?.check_signatures?.["pr-gates"]).toBe("unknown");
    expect(parsed.r5?.check_signatures?.["pr-gates"]).toBe("unknown");
  });

  test("AC-d3: check clusters split by signature and use unknown fallback", () => {
    const rows: RunRow[] = [
      {
        run_id: "a1",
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
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "TypeError: boom" },
        error_code: null,
      },
      {
        run_id: "a2",
        task_id: "t",
        plan_id: "p",
        attempt: 2,
        claimed_ts: "2024-01-01T00:00:02.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "watch server > latency under 500ms" },
        error_code: null,
      },
      {
        run_id: "a3",
        task_id: "t",
        plan_id: "p",
        attempt: 3,
        claimed_ts: "2024-01-01T00:00:03.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: {},
        error_code: null,
      },
    ];

    expect(clusters(rows).map((c) => c.key).sort()).toEqual([
      "check:pr-gates: TypeError: boom",
      "check:pr-gates: unknown",
      "check:pr-gates: watch server > latency under 500ms",
    ]);
    expect(clusters(rows).some((c) => c.key.includes("undefined"))).toBe(false);
  });

  test("AC-d4: staleness excludes by default and includes with includeStale", () => {
    const rows: RunRow[] = [
      {
        run_id: "f1",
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
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "recurring" },
        error_code: null,
      },
      {
        run_id: "f2",
        task_id: "t",
        plan_id: "p",
        attempt: 1,
        claimed_ts: "2024-01-01T00:00:02.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "stale" },
        error_code: null,
      },
      { run_id: "p1", task_id: "t", plan_id: "p", attempt: 1, claimed_ts: "2024-01-01T00:00:03.000Z", harness: "h", model: "m", outcome: "verified_pass", duration_ms: 1, capsule_bytes: 1, worker_log_bytes: 1, failed_checks: [], failed_criteria: [], check_signatures: {}, error_code: null },
      { run_id: "p2", task_id: "t", plan_id: "p", attempt: 1, claimed_ts: "2024-01-01T00:00:04.000Z", harness: "h", model: "m", outcome: "verified_pass", duration_ms: 1, capsule_bytes: 1, worker_log_bytes: 1, failed_checks: [], failed_criteria: [], check_signatures: {}, error_code: null },
      {
        run_id: "f3",
        task_id: "t",
        plan_id: "p",
        attempt: 1,
        claimed_ts: "2024-01-01T00:00:05.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "recurring" },
        error_code: null,
      },
      {
        run_id: "f4",
        task_id: "t",
        plan_id: "p",
        attempt: 1,
        claimed_ts: "2024-01-01T00:00:06.000Z",
        harness: "h",
        model: "m",
        outcome: "verified_fail",
        duration_ms: 1,
        capsule_bytes: 1,
        worker_log_bytes: 1,
        failed_checks: ["pr-gates"],
        failed_criteria: [],
        check_signatures: { "pr-gates": "two-passes" },
        error_code: null,
      },
      { run_id: "p3", task_id: "t", plan_id: "p", attempt: 1, claimed_ts: "2024-01-01T00:00:07.000Z", harness: "h", model: "m", outcome: "verified_pass", duration_ms: 1, capsule_bytes: 1, worker_log_bytes: 1, failed_checks: [], failed_criteria: [], check_signatures: {}, error_code: null },
      { run_id: "p4", task_id: "t", plan_id: "p", attempt: 1, claimed_ts: "2024-01-01T00:00:08.000Z", harness: "h", model: "m", outcome: "verified_pass", duration_ms: 1, capsule_bytes: 1, worker_log_bytes: 1, failed_checks: [], failed_criteria: [], check_signatures: {}, error_code: null },
    ];

    const defaultClusters = clusters(rows);
    expect(defaultClusters.map((c) => c.key).sort()).toEqual(["check:pr-gates: recurring", "check:pr-gates: two-passes"]);

    const withStale = clusters(rows, { includeStale: true });
    const stale = withStale.find((c) => c.key === "check:pr-gates: stale");
    const twoPasses = withStale.find((c) => c.key === "check:pr-gates: two-passes");
    const recurring = withStale.find((c) => c.key === "check:pr-gates: recurring");
    expect(stale?.stale).toBe(true);
    expect(twoPasses?.stale).toBe(false);
    expect(recurring?.last_ts).toBe("2024-01-01T00:00:05.000Z");
  });

  test("AC-d5: CLI --all includes stale clusters; improve ignores stale-only failures", async () => {
    const ctx = mkCtx();
    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "claimed", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(2, "verified_fail", { run_id: "p.build-a1", task_id: "p.build" }),
      env(3, "claimed", { run_id: "pass-1", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(4, "verified_pass", { run_id: "pass-1", task_id: "p.build" }),
      env(5, "claimed", { run_id: "pass-2", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(6, "verified_pass", { run_id: "pass-2", task_id: "p.build" }),
      env(7, "claimed", { run_id: "pass-3", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(8, "verified_pass", { run_id: "pass-3", task_id: "p.build" }),
    ]);
    mkdirSync(join(ctx.root, ".factory/runs/p.build-a1"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a1/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');

    const base = await cli(ctx, "introspect");
    const all = await cli(ctx, "introspect", "--all");
    expect(base.code).toBe(0);
    expect(all.code).toBe(0);
    const baseOut = JSON.parse(base.out) as { runs: number; clusters: { key: string }[] };
    const allOut = JSON.parse(all.out) as { runs: number; clusters: { key: string }[] };
    expect(baseOut.runs).toBe(allOut.runs);
    expect(baseOut.clusters).toEqual([]);
    expect(allOut.clusters.map((c) => c.key)).toEqual(["check:pr-gates: unknown"]);

    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);
    const improved = await cli(ctx, "improve");
    expect(improved.code).toBe(0);
    expect((JSON.parse(improved.out) as { proposal: string | null }).proposal).toBeNull();
  });

  test("AC-d6: legacy expectations updated (unknown key, last_ts/stale, help prefix unchanged)", async () => {
    const c = clusters(runRows(ev, files));
    expect(c[0]?.key).toBe("check:pr-gates: unknown");
    expect(c[0]?.last_ts).toBe("2024-01-01T00:00:01.000Z");
    expect(c[0]?.stale).toBe(false);

    const help = await cli(mkCtx(), "--help");
    expect(help.out).toContain("introspect [--since ISO] [--all]  per-run metrics and failure clusters (read-only; --all keeps stale clusters)");
  });
});
