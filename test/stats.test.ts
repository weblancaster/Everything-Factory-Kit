import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EventName, Envelope } from "../src/events";
import { stats } from "../src/stats";
import { cli, errCode, mkCtx } from "./helpers";

const env = (seq: number, event: EventName, over: Partial<Envelope> = {}): Envelope => ({
  ts: `2024-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
  seq,
  event,
  state_version: seq,
  attempt: null,
  duration_ms: null,
  plan_id: null,
  task_id: null,
  run_id: null,
  lineage_id: null,
  role: null,
  stage: null,
  tier: null,
  status: null,
  contract_sha256: null,
  harness: null,
  model: null,
  gate_status: null,
  error_code: null,
  missing_capability: null,
  artifacts_sha256: null,
  merged_externally: null,
  head_matches: null,
  ...over,
});

const writeEvents = (path: string, events: Envelope[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};

describe("stats (AC-1, AC-2)", () => {
  test("AC-1 fixture roll-up numbers", () => {
    const s = stats([
      {
        path: ".factory/events.jsonl",
        events: [
          env(1, "claimed", { task_id: "p1.build", status: "claimed", attempt: 1, harness: "w", model: "m-0", duration_ms: 50 }),
          env(2, "submitted", { task_id: "p1.build", status: "submitted", attempt: 1, harness: "w", model: "m-0", duration_ms: 100 }),
          env(3, "verified_fail", { task_id: "p1.build", status: "verified_fail", attempt: 1, harness: "w", model: "m-1", duration_ms: 300 }),
          env(4, "requeued", { task_id: "p1.build", status: "queued", attempt: 1, harness: "w" }),
          env(5, "claimed", { task_id: "p1.build", status: "claimed", attempt: 2, harness: "w" }),
          env(6, "verified_pass", { task_id: "p1.build", status: "verified_pass", attempt: 2, harness: "r" }),
          env(7, "released", { task_id: "p1.build", status: "released", attempt: 2, harness: "r" }),
          env(8, "claimed", { task_id: "p2.review", status: "claimed", attempt: 1, harness: "w" }),
          env(9, "CLAIM_EXPIRED", { task_id: "p2.review", status: "queued", attempt: 1, harness: "w", error_code: "CLAIM_EXPIRED" }),
        ],
      },
    ], []);

    expect(s.by_event.claimed).toBe(3);
    expect(s.tasks).toEqual({ total: 2, released: 1, retried: 1, blocked: 0 });
    expect(s.by_harness.w).toEqual({
      outcomes: 3,
      pass: 0,
      fail: 1,
      model: "m-1",
      duration_ms: { n: 3, median: 100, max: 300 },
    });
    expect(s.by_harness.r).toBeDefined();
    expect(s.by_harness.r!.outcomes).toBe(1);
    expect(s.by_harness.r!.pass).toBe(1);
  });

  test("AC-2 null harness, lower-middle median, last model, blocked_founder, empty log", () => {
    const mixed = stats([
      {
        path: "one/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "t1", status: "submitted", attempt: 1, harness: null, model: "m1", duration_ms: 10 }),
          env(2, "submitted", { task_id: "t1", status: "submitted", attempt: 1, harness: null, model: null, duration_ms: 20 }),
          env(3, "review_failed", { task_id: "t1", status: "submitted", attempt: 1, harness: null, model: "m2", duration_ms: 30 }),
          env(4, "blocked_founder", { task_id: "t1", status: "blocked_founder", attempt: 1, harness: null, duration_ms: 40 }),
        ],
      },
    ], []);
    expect(mixed.by_harness.unknown).toBeDefined();
    expect(mixed.by_harness.unknown!.duration_ms).toEqual({ n: 4, median: 20, max: 40 });
    expect(mixed.by_harness.unknown!.model).toBe("m2");
    expect(mixed.tasks.blocked).toBe(1);

    const empty = stats([], []);
    expect(empty.events).toBe(0);
    expect(empty.by_harness).toEqual({});
  });
});

describe("stats CLI (AC-3..AC-6)", () => {
  test("AC-3 efk stats is read-only even with an expired claim", async () => {
    const ctx = mkCtx();
    const log = join(ctx.root, ".factory/events.jsonl");
    writeEvents(log, [
      env(1, "claimed", {
        task_id: "p1.build",
        status: "claimed",
        attempt: 1,
        ts: "2000-01-01T00:00:00.000Z",
        harness: "w",
      }),
    ]);
    const before = readFileSync(log, "utf8");
    const r = await cli(ctx, "stats");
    expect(r.code).toBe(0);
    expect(readFileSync(log, "utf8")).toBe(before);
  });

  test("AC-4 --history reads A then B then current; missing dirs listed; same task_id across sources counts as multiple tasks", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "factory/history"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/history/index.txt"), "1 backups/a events=1\n2 backups/b events=1\n3 backups/missing events=0\n");
    writeEvents(join(ctx.root, "backups/a/events.jsonl"), [env(1, "task_queued", { task_id: "p1.build", status: "queued", harness: "h", model: "mA" })]);
    writeEvents(join(ctx.root, "backups/b/events.jsonl"), [env(1, "task_queued", { task_id: "p1.build", status: "queued", harness: "h", model: "mB" })]);
    writeEvents(join(ctx.root, ".factory/events.jsonl"), [env(1, "task_queued", { task_id: "p1.build", status: "queued", harness: "h", model: null })]);

    const r = await cli(ctx, "stats", "--history");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out) as Record<string, unknown>;
    expect(out.sources).toBe(3);
    expect(out.sources_missing).toEqual([join("backups/missing", "events.jsonl")]);
    expect((out.tasks as { total: number }).total).toBe(3);
    const h = (out.by_harness as Record<string, { model: string }>).h;
    expect(h).toBeDefined();
    expect(h!.model).toBe("mB");
  });

  test("AC-4b outside-root history path fails HISTORY_INDEX_INVALID", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "factory/history"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/history/index.txt"), "1 ../outside events=1\n");
    const r = await cli(ctx, "stats", "--history");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("HISTORY_INDEX_INVALID");
  });

  test("AC-4b bare repo with no .factory exits 0 with current log in sources_missing", async () => {
    const ctx = mkCtx();
    const r = await cli(ctx, "stats");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out) as { events: number; sources_missing: string[] };
    expect(out.events).toBe(0);
    expect(out.sources_missing).toEqual([".factory/events.jsonl"]);
  });

  test("AC-5 corrupt backup log with --history fails EVENT_LOG_CORRUPT", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "factory/history"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/history/index.txt"), "1 backups/a events=1\n");
    mkdirSync(join(ctx.root, "backups/a"), { recursive: true });
    writeFileSync(join(ctx.root, "backups/a/events.jsonl"), "{not json\n");
    const r = await cli(ctx, "stats", "--history");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("EVENT_LOG_CORRUPT");
  });

  test("AC-6 --history without index.txt equals no-flag output with sources_missing []", async () => {
    const ctx = mkCtx();
    writeEvents(join(ctx.root, ".factory/events.jsonl"), [env(1, "plan_added", { plan_id: "p1" })]);
    const plain = await cli(ctx, "stats");
    const hist = await cli(ctx, "stats", "--history");
    expect(hist.code).toBe(0);
    expect(hist.out).toBe(plain.out);
    const out = JSON.parse(hist.out) as { sources_missing: string[] };
    expect(out.sources_missing).toEqual([]);
  });
});
