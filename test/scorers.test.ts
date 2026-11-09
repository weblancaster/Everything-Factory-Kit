import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256 } from "../src/hash";
import { loadScorers, sampleRuns } from "../src/scorers";
import { cli, draft, env, errCode, mkCtx } from "./helpers";
import type { Envelope } from "../src/events";

const writeEvents = (path: string, events: Envelope[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};

const expectScorerInvalid = (fn: () => unknown) => {
  try {
    fn();
    expect.unreachable("expected SCORER_INVALID");
  } catch (e) {
    expect((e as { code?: string }).code).toBe("SCORER_INVALID");
  }
};

describe("scorers", () => {
  test("AC-1 front-matter validation", () => {
    const ctx = mkCtx();
    const dir = join(ctx.root, "factory/scorers");
    mkdirSync(dir, { recursive: true });

    writeFileSync(join(dir, "good.md"), `---\nid: good\nsample_rate: 0.5\nscale: binary\napplies_to: {}\n---\nNo generic filler.`);
    expect(loadScorers(ctx).map((s) => s.id)).toEqual(["good"]);

    writeFileSync(join(dir, "bad-rate.md"), `---\nid: bad-rate\nsample_rate: 0\nscale: binary\n---\nbody`);
    expectScorerInvalid(() => loadScorers(ctx));

    writeFileSync(join(dir, "bad-rate.md"), `---\nid: bad-rate\nsample_rate: 1.5\nscale: binary\n---\nbody`);
    expectScorerInvalid(() => loadScorers(ctx));

    writeFileSync(join(dir, "bad-rate.md"), `---\nsample_rate: 0.5\nscale: binary\n---\nbody`);
    expectScorerInvalid(() => loadScorers(ctx));

    writeFileSync(join(dir, "bad-rate.md"), `---\nid: not-the-stem\nsample_rate: 0.5\nscale: binary\n---\nbody`);
    expectScorerInvalid(() => loadScorers(ctx));
  });

  test("AC-2/3 deterministic sample, skips already-scored and non-released", () => {
    const released = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n, i) => env(i + 1, "released", { run_id: `p.build-a${n}`, task_id: "p.build", role: "engineer" }));
    const withNoise = [
      ...released,
      env(20, "claimed", { run_id: "p.build-a11", task_id: "p.build", role: "engineer" }),
    ];
    const scorer = {
      id: "quality-check",
      rubricPath: "factory/scorers/quality-check.md",
      resultPathFor: (runId: string) => `.factory/runs/${runId}/scores/quality-check.json`,
      applies_to: {},
      sample_rate: 0.5,
      scale: "binary" as const,
      body: "text",
    };

    const a = sampleRuns(withNoise, [scorer], () => []);
    const b = sampleRuns(withNoise, [scorer], () => []);
    expect(a).toEqual(b);
    expect(a.map((x) => x.run_id)).toEqual(["p.build-a10", "p.build-a2", "p.build-a3", "p.build-a5", "p.build-a6", "p.build-a7", "p.build-a8"]);

    const scored = [...withNoise, {
      ...env(21, "claimed"),
      event: "scored",
      run_id: "p.build-a2",
      scorer_id: "quality-check",
      flagged: true,
      citation_sha256: sha256("x"),
    } as unknown as Envelope];

    const skipped = sampleRuns(scored, [scorer], () => []);
    expect(skipped.map((x) => x.run_id)).not.toContain("p.build-a2");
    expect(skipped.map((x) => x.run_id)).not.toContain("p.build-a11");
  });

  test("AC-2b/8/10 deterministic ordering, applies_to.artifacts, and --since on released ts", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    mkdirSync(join(ctx.root, "factory/scorers"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/scorers/a-first.md"), `---\nid: a-first\nsample_rate: 1\nscale: binary\napplies_to:\n  artifacts:\n    - "**/*.md"\n---\nA`);
    writeFileSync(join(ctx.root, "factory/scorers/z-last.md"), `---\nid: z-last\nsample_rate: 1\nscale: binary\napplies_to: {}\n---\nZ`);

    mkdirSync(join(ctx.root, ".factory/runs/p.build-a1"), { recursive: true });
    mkdirSync(join(ctx.root, ".factory/runs/p.build-a2"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a1/result.json"), JSON.stringify({ summary: "ok", artifacts: ["docs/a.md"] }));
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a2/result.json"), JSON.stringify({ summary: "ok", artifacts: ["src/a.ts"] }));

    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "released", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", role: "engineer", ts: "2026-01-01T00:00:01.000Z" }),
      env(2, "released", { run_id: "p.build-a2", task_id: "p.build", plan_id: "p", role: "engineer", ts: "2026-01-01T00:00:02.000Z" }),
    ]);

    const plan = await cli(ctx, "score", "plan", "--since", "2026-01-01T00:00:02Z");
    expect(plan.code).toBe(0);
    const items = (JSON.parse(plan.out) as { items: { scorer_id: string; run_id: string }[] }).items;
    expect(items.map((x) => ({ scorer_id: x.scorer_id, run_id: x.run_id }))).toEqual([
      { scorer_id: "z-last", run_id: "p.build-a2" },
    ]);
  });

  test("AC-4/5/9 record validates shape, blocks duplicates, hashes citation, and plan omits capsule/progress", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    mkdirSync(join(ctx.root, "factory/scorers"), { recursive: true });
    writeFileSync(join(ctx.root, "factory/scorers/redundant-tests.md"), `---\nid: redundant-tests\nsample_rate: 1\nscale: binary\napplies_to: {}\n---\nDo not write redundant tests.`);

    mkdirSync(join(ctx.root, ".factory/runs/p.build-a1"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a1/result.json"), JSON.stringify({ summary: "ok", artifacts: ["out/a.txt"] }));
    mkdirSync(join(ctx.root, "out"), { recursive: true });
    writeFileSync(join(ctx.root, "out/a.txt"), "x");

    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "released", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", role: "engineer", ts: "2026-01-01T00:00:01.000Z" }),
    ]);

    const plan = await cli(ctx, "score", "plan");
    expect(plan.code).toBe(0);
    const item = (JSON.parse(plan.out) as { items: { result_path: string; rubric_path: string; artifacts: string[] }[] }).items[0]!;
    expect(item.result_path).toBe(".factory/runs/p.build-a1/scores/redundant-tests.json");
    expect(item.rubric_path).toBe("factory/scorers/redundant-tests.md");
    expect(item.artifacts).toEqual(["out/a.txt"]);
    expect(plan.out.includes("capsule.md")).toBe(false);
    expect(plan.out.includes("progress.md")).toBe(false);

    const bad = join(ctx.root, "bad-score.json");
    writeFileSync(bad, JSON.stringify({ flagged: 1, citation: "x" }));
    const invalid = await cli(ctx, "score", "record", "redundant-tests", "p.build-a1", bad);
    expect(invalid.code).toBe(1);
    expect(errCode(invalid)).toBe("RESULT_INVALID");

    const ok = join(ctx.root, "score.json");
    const citation = "test/scorers.test.ts:1";
    writeFileSync(ok, JSON.stringify({ flagged: true, citation }));
    const first = await cli(ctx, "score", "record", "redundant-tests", "p.build-a1", ok);
    expect(first.code).toBe(0);

    const second = await cli(ctx, "score", "record", "redundant-tests", "p.build-a1", ok);
    expect(second.code).toBe(1);
    expect(errCode(second)).toBe("SCORE_EXISTS");

    const log = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    expect(log.includes(citation)).toBe(false);
    expect(log.includes(sha256(citation))).toBe(true);

    const unknown = await cli(ctx, "score", "record", "missing", "p.build-a1", ok);
    expect(unknown.code).toBe(1);
    expect(errCode(unknown)).toBe("SCORER_UNKNOWN");
  });
});
