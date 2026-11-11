import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Envelope } from "../src/events";
import { stats } from "../src/stats";
import { cli, env, errCode, mkCtx } from "./helpers";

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

describe("stats by_builder + first_pass_yield (s12)", () => {
  test("AC-1 verdicts are credited to the attempt builder (not verifier harness)", () => {
    const s = stats([
      {
        path: ".factory/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "p1.build", attempt: 1, harness: "a", model: "ma" }),
          env(2, "verified_fail", { task_id: "p1.build", attempt: 1, harness: "r" }),
          env(3, "submitted", { task_id: "p1.build", attempt: 2, harness: "b", model: "mb" }),
          env(4, "verified_pass", { task_id: "p1.build", attempt: 2, harness: "r" }),
        ],
      },
    ], []);

    expect(s.by_builder.a).toEqual({ attempts: 1, pass: 0, fail: 1, first_pass: 0, model: "ma" });
    expect(s.by_builder.b).toEqual({ attempts: 1, pass: 1, fail: 0, first_pass: 0, model: "mb" });
    expect(s.by_builder.r).toBeUndefined();
  });

  test("AC-6: efk stats reports first_attempt_pass_rate for a fixture with one first-attempt pass and one second-attempt pass (0.5), and null with no verdicts", () => {
    const fixture = stats([
      {
        path: "one/events.jsonl",
        events: [
          env(1, "claimed", { task_id: "t1", attempt: 1, run_id: "t1-a1" }),
          env(2, "submitted", { task_id: "t1", attempt: 1, run_id: "t1-a1" }),
          env(3, "verified_pass", { task_id: "t1", attempt: 1, run_id: "t1-a1" }),

          env(4, "claimed", { task_id: "t2", attempt: 1, run_id: "t2-a1" }),
          env(5, "submitted", { task_id: "t2", attempt: 1, run_id: "t2-a1" }),
          env(6, "verified_fail", { task_id: "t2", attempt: 1, run_id: "t2-a1" }),
          env(7, "claimed", { task_id: "t2", attempt: 2, run_id: "t2-a2" }),
          env(8, "submitted", { task_id: "t2", attempt: 2, run_id: "t2-a2" }),
          env(9, "verified_pass", { task_id: "t2", attempt: 2, run_id: "t2-a2" }),
        ],
      },
    ], []);

    expect(fixture.first_attempt_pass_rate).toBe(0.5);

    const empty = stats([], []);
    expect(empty.first_attempt_pass_rate).toBeNull();

    const noVerdicts = stats([
      {
        path: "one/events.jsonl",
        events: [
          env(1, "claimed", { task_id: "t1", attempt: 1, run_id: "t1-a1" }),
          env(2, "submitted", { task_id: "t1", attempt: 1, run_id: "t1-a1" }),
        ],
      },
    ], []);
    expect(noVerdicts.first_attempt_pass_rate).toBeNull();
  });

  test("AC-2 first_pass_yield uses first verdict of attempt 1 and rounds to 2 decimals", () => {
    const half = stats([
      {
        path: "one/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "t1", attempt: 1, harness: "a" }),
          env(2, "verified_pass", { task_id: "t1", attempt: 1, harness: "rv" }),

          env(3, "submitted", { task_id: "t2", attempt: 1, harness: "b" }),
          env(4, "verified_fail", { task_id: "t2", attempt: 1, harness: "rv" }),
          env(5, "submitted", { task_id: "t2", attempt: 2, harness: "b" }),
          env(6, "verified_pass", { task_id: "t2", attempt: 2, harness: "rv" }),

          env(7, "submitted", { task_id: "t3", attempt: 1, harness: "c" }),
        ],
      },
    ], []);

    expect(half.first_pass_yield).toBe(0.5);

    const thirds = stats([
      {
        path: "two/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "x1", attempt: 1, harness: "a" }),
          env(2, "verified_pass", { task_id: "x1", attempt: 1, harness: "rv" }),

          env(3, "submitted", { task_id: "x2", attempt: 1, harness: "b" }),
          env(4, "verified_fail", { task_id: "x2", attempt: 1, harness: "rv" }),

          env(5, "submitted", { task_id: "x3", attempt: 1, harness: "c" }),
          env(6, "verified_fail", { task_id: "x3", attempt: 1, harness: "rv" }),
        ],
      },
    ], []);

    expect(thirds.first_pass_yield).toBe(0.33);
  });

  test("Review-2: pass/fail counts every verdict; first-pass locks on first attempt-1 verdict despite reverify", () => {
    const s = stats([
      {
        path: "reverify/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "t1", attempt: 1, harness: "a" }),
          env(2, "verified_pass", { task_id: "t1", attempt: 1, harness: "rv" }),
          env(3, "reverify", { task_id: "t1", attempt: 1, harness: "rv" }),
          env(4, "verified_fail", { task_id: "t1", attempt: 1, harness: "rv" }),
        ],
      },
    ], []);

    expect(s.by_builder.a).toEqual({ attempts: 1, pass: 1, fail: 1, first_pass: 1, model: null });
    expect(s.first_pass_yield).toBe(1);
  });

  test("AC-3 no submitted => unknown; verdict attempt null excluded from first-pass denominator; empty log => null yield", () => {
    const s = stats([
      {
        path: "one/events.jsonl",
        events: [env(1, "verified_pass", { task_id: "t1", attempt: null, harness: "rv" })],
      },
    ], []);

    expect(s.by_builder.unknown).toEqual({ attempts: 0, pass: 1, fail: 0, first_pass: 0, model: null });
    expect(s.first_pass_yield).toBeNull();

    const empty = stats([], []);
    expect(empty.by_builder).toEqual({});
    expect(empty.first_pass_yield).toBeNull();
  });

  test("AC-4 sources are isolated for builder attribution", () => {
    const s = stats([
      {
        path: "a/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "shared", attempt: 1, harness: "alpha" }),
          env(2, "verified_pass", { task_id: "shared", attempt: 1, harness: "rv" }),
        ],
      },
      {
        path: "b/events.jsonl",
        events: [
          env(1, "verified_fail", { task_id: "shared", attempt: 1, harness: "rv" }),
        ],
      },
    ], []);

    expect(s.by_builder.alpha).toEqual({ attempts: 1, pass: 1, fail: 0, first_pass: 1, model: null });
    expect(s.by_builder.unknown).toEqual({ attempts: 0, pass: 0, fail: 1, first_pass: 0, model: null });
  });

  test("AC-5 conservation invariant: by_builder pass/fail sums equal by_event verified counts", () => {
    const s = stats([
      {
        path: ".factory/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "t1", attempt: 1, harness: "a" }),
          env(2, "verified_pass", { task_id: "t1", attempt: 1, harness: "rv" }),
          env(3, "verified_fail", { task_id: "t1", attempt: 1, harness: "rv" }),
          env(4, "verified_fail", { task_id: "no-sub", attempt: 1, harness: "rv" }),
        ],
      },
    ], []);

    const totals = Object.values(s.by_builder).reduce(
      (acc, b) => ({ pass: acc.pass + b.pass, fail: acc.fail + b.fail }),
      { pass: 0, fail: 0 },
    );

    expect(totals.pass).toBe(s.by_event.verified_pass ?? 0);
    expect(totals.fail).toBe(s.by_event.verified_fail ?? 0);
  });
});

describe("stats flow (self-34)", () => {
  const human = { kind: "human" as const, id: "founder", session: "tty" };

  test("AC-1 human touches + cycle time per released plan", () => {
    const s = stats([{ path: ".factory/events.jsonl", events: [
      env(1, "plan_added", { plan_id: "p1", actor: human }),
      env(2, "plan_approved", { plan_id: "p1", actor: human }),
      env(3, "claimed", { plan_id: "p1", task_id: "p1.build", status: "claimed" }),
      env(4, "verified_pass", { plan_id: "p1", task_id: "p1.build", status: "verified_pass" }),
      env(10, "released", { plan_id: "p1", task_id: "p1.build", status: "released", actor: human }),
      env(11, "plan_approved", { plan_id: "p2", actor: human }),
      env(12, "claimed", { plan_id: "p2", task_id: "p2.build", status: "claimed" }),
    ] }], []);
    expect(s.flow).toEqual({
      plans_released: 1,
      touches: { gates: 3, interventions: 0, gates_per_plan: 3, interventions_per_plan: 0 },
      cycle_ms: { n: 1, median: 8000, max: 8000 },
    });
  });

  test("AC-2 empty log, missing actor, released without approval", () => {
    expect(stats([], []).flow).toEqual({
      plans_released: 0,
      touches: { gates: 0, interventions: 0, gates_per_plan: null, interventions_per_plan: null },
      cycle_ms: { n: 0, median: null, max: null },
    });

    const noActor = env(1, "released", { plan_id: "p9", task_id: "p9.build", status: "released" });
    delete (noActor as { actor?: unknown }).actor;
    const s = stats([{ path: "x/events.jsonl", events: [noActor] }], []);
    expect(s.flow).toEqual({
      plans_released: 1,
      touches: { gates: 0, interventions: 0, gates_per_plan: 0, interventions_per_plan: 0 },
      cycle_ms: { n: 0, median: null, max: null },
    });
  });

  test("AC-3 two sources with the same plan_id are not merged", () => {
    const h = { kind: "human" as const, id: "f", session: "s" };
    const src = (p: string) => ({ path: p, events: [
      env(1, "plan_approved", { plan_id: "p1", actor: h }),
      env(3, "released", { plan_id: "p1", task_id: "p1.build", status: "released" }),
    ] });
    const s = stats([src("a/events.jsonl"), src("b/events.jsonl")], []);
    expect(s.flow.plans_released).toBe(2);
    expect(s.flow.touches).toEqual({ gates: 2, interventions: 0, gates_per_plan: 1, interventions_per_plan: 0 });
    expect(s.flow.cycle_ms).toEqual({ n: 2, median: 2000, max: 2000 });
  });

  test("AC-7 released with actor agent + approved_via tty counts as a gate", () => {
    const s = stats([{ path: "x/events.jsonl", events: [
      env(1, "plan_approved", { plan_id: "p7", actor: { kind: "agent", id: "a", session: "s" }, approved_via: "tty" }),
      env(2, "released", { plan_id: "p7", task_id: "p7.build", status: "released", actor: { kind: "agent", id: "a", session: "s" }, approved_via: "tty" }),
    ] }], []);
    expect(s.flow.touches.gates).toBe(2);
    expect(s.flow.touches.gates_per_plan).toBe(2);
  });

  test("AC-8 partially released plan is excluded", () => {
    const s = stats([{ path: "x/events.jsonl", events: [
      env(1, "plan_approved", { plan_id: "p3", actor: human }),
      env(2, "released", { plan_id: "p3", task_id: "p3.a", status: "released", approved_via: "tty" }),
      env(3, "claimed", { plan_id: "p3", task_id: "p3.b", status: "claimed" }),
    ] }], []);
    expect(s.flow).toEqual({
      plans_released: 0,
      touches: { gates: 0, interventions: 0, gates_per_plan: null, interventions_per_plan: null },
      cycle_ms: { n: 0, median: null, max: null },
    });
  });

  test("AC-9 interventions count on released plans", () => {
    const s = stats([{ path: "x/events.jsonl", events: [
      env(1, "plan_approved", { plan_id: "p9", actor: human }),
      env(2, "requeued", { plan_id: "p9", task_id: "p9.build", status: "queued" }),
      env(3, "reverify", { plan_id: "p9", task_id: "p9.build", status: "submitted" }),
      env(4, "released", { plan_id: "p9", task_id: "p9.build", status: "released" }),
    ] }], []);
    expect(s.flow.touches.interventions).toBe(2);
    expect(s.flow.touches.interventions_per_plan).toBe(2);
  });

  test("AC-10 approved_via chat counts as a gate", () => {
    const s = stats([{ path: "x/events.jsonl", events: [
      env(1, "plan_approved", { plan_id: "pc", approved_via: "chat" }),
      env(2, "released", { plan_id: "pc", task_id: "pc.build", status: "released", approved_via: "chat" }),
    ] }], []);
    expect(s.flow.touches).toEqual({ gates: 2, interventions: 0, gates_per_plan: 2, interventions_per_plan: 0 });
  });
});

describe("stats cost (self-35)", () => {
  test("AC-4: no usage anywhere keeps total_usd and per_released null", () => {
    const s = stats([
      {
        path: ".factory/events.jsonl",
        events: [
          env(1, "submitted", { task_id: "p1.build", role: "engineer", status: "submitted", attempt: 1, model: "m1" }),
          env(2, "verified_pass", { task_id: "p1.build", role: "reviewer", status: "verified_pass", attempt: 1, model: "m2" }),
          env(3, "released", { task_id: "p1.build", status: "released", attempt: 1 }),
        ],
      },
    ], []);

    expect(s.cost.runs_total).toBe(2);
    expect(s.cost.runs_with_usage).toBe(0);
    expect(s.cost.total_usd).toBeNull();
    expect(s.cost.per_released).toBeNull();
  });

  test("AC-5/6/7: per_released includes failed attempt spend; by_role and by_model split; pass_rate uses builder model", () => {
    const s = stats([
      {
        path: ".factory/events.jsonl",
        events: [
          env(1, "submitted", {
            task_id: "p1.build", role: "engineer", status: "submitted", attempt: 1, model: "mA",
            input_tokens: 100, output_tokens: 10, cost_usd: 1.0, usage_source: "self",
          }),
          env(2, "verified_fail", { task_id: "p1.build", role: "reviewer", status: "verified_fail", attempt: 1, model: "mR" }),
          env(3, "requeued", { task_id: "p1.build", status: "queued", attempt: 1 }),
          env(4, "submitted", {
            task_id: "p1.build", role: "engineer", status: "submitted", attempt: 2, model: null,
            input_tokens: 50, output_tokens: 5, cost_usd: 0.5, usage_source: "self",
          }),
          env(5, "verified_pass", { task_id: "p1.build", role: "reviewer", status: "verified_pass", attempt: 2, model: "mR" }),
          env(6, "released", { task_id: "p1.build", status: "released", attempt: 2 }),
          env(7, "review_failed", {
            task_id: "p2.check", role: "reviewer", status: "submitted", attempt: 1, model: "mR",
            input_tokens: 20, output_tokens: 2, cost_usd: 0.25, usage_source: "estimate",
          }),
        ],
      },
    ], []);

    expect(s.cost.runs_total).toBe(5);
    expect(s.cost.runs_with_usage).toBe(3);
    expect(s.cost.input_tokens).toBe(170);
    expect(s.cost.output_tokens).toBe(17);
    expect(s.cost.total_usd).toBe(1.75);
    expect(s.cost.per_released).toBe(1.5);

    expect(s.cost.by_role.engineer).toEqual({ usd: 1.5, runs: 2, input_tokens: 150, output_tokens: 15 });
    expect(s.cost.by_role.checker).toEqual({ usd: 0.25, runs: 3, input_tokens: 20, output_tokens: 2 });
    expect(s.cost.by_role.reviewer).toBeUndefined();

    expect(s.cost.by_model.mA).toEqual({ usd: 1, runs: 1, pass_rate: 0 });
    expect(s.cost.by_model.unknown).toEqual({ usd: 0.5, runs: 1, pass_rate: 1 });
    expect(s.cost.by_model.mR).toEqual({ usd: 0.25, runs: 3, pass_rate: null });
  });
});

describe("stats scorers (self-36)", () => {
  test("AC-7: scorer rates roll up with round2", () => {
    const s = stats([{ path: ".factory/events.jsonl", events: [
      env(1, "scored", { scorer_id: "generic-padding", flagged: true, run_id: "p.build-a1" }),
      env(2, "scored", { scorer_id: "generic-padding", flagged: true, run_id: "p.build-a2" }),
      env(3, "scored", { scorer_id: "generic-padding", flagged: false, run_id: "p.build-a3" }),
    ] }], []);

    expect(s.scorers["generic-padding"]).toEqual({ sampled: 3, flagged: 2, rate: 0.67 });
  });

  test("AC-13: scored events do not change cost totals", () => {
    const base = [
      env(1, "submitted", { task_id: "p1.build", role: "engineer", status: "submitted", attempt: 1, model: "m1", input_tokens: 10, output_tokens: 3, cost_usd: 0.2 }),
      env(2, "verified_pass", { task_id: "p1.build", role: "reviewer", status: "verified_pass", attempt: 1, model: "m2", input_tokens: 5, output_tokens: 1, cost_usd: 0.1 }),
      env(3, "released", { task_id: "p1.build", status: "released", attempt: 1 }),
    ] as Envelope[];

    const before = stats([{ path: "x/events.jsonl", events: base }], []);
    const after = stats([{ path: "x/events.jsonl", events: [...base, env(4, "scored", { scorer_id: "generic-padding", flagged: true, run_id: "p1.build-a1" })] }], []);

    expect(after.cost).toEqual(before.cost);
    expect(after.cost.runs_total).toBe(before.cost.runs_total);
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
