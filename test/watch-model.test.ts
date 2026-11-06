import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildView } from "../src/watch/model";
import { validateConfig } from "../src/config";
import { cli, draft, mkCtx } from "./helpers";

const ev = (f: string) =>
  readFileSync(`test/fixtures/watch/${f}`, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
const cfg = validateConfig(JSON.parse(readFileSync("test/fixtures/watch/efk.yaml", "utf8"))).config!;

describe("buildView", () => {
  test("both runs ship", () => {
    const v = buildView(cfg, ev("s1s2.events.jsonl"));
    expect(v.seq).toBe(14);
    expect(v.tokens.find((t) => t.task_id === "s2-run-telemetry.build")!.pos).toEqual({ at: "shipped" });
    expect(v.stats.shipped).toBe(2);
    expect(v.stats.median_build_ms).toBe((128241 + 262033) / 2);
    expect(v.stats.first_pass_rate).toBe(1);
    expect(v.needs_you).toEqual([]);
  });

  test("scrub to claimed puts token on engineer", () => {
    const v = buildView(cfg, ev("s1s2.events.jsonl"), 11);
    expect(v.tokens.find((t) => t.task_id === "s2-run-telemetry.build")!.pos).toEqual({ at: "role", role: "engineer" });
    expect(v.tokens.find((t) => t.task_id === "s1-doctor-root.build")!.pos).toEqual({ at: "shipped" });
  });

  test("before approval the plan waits at the gate", () => {
    const first = ev("s1s2.events.jsonl")[0]!; // seq 1 plan_added
    const v = buildView(cfg, ev("s1s2.events.jsonl"), first.seq);
    expect(v.gates.find((g) => g.id === "approve_plan")!.waiting).toEqual([first.plan_id]);
    expect(v.needs_you[0]!.command).toBe(`efk approve ${first.plan_id}`);
  });

  test("fail loop ends at founder gate, attempt 2, first-pass 0", () => {
    const v = buildView(cfg, ev("fail-loop.events.jsonl"));
    const t = v.tokens.find((x) => !x.task_id.startsWith("plan:"))!;
    expect(t.pos).toEqual({ at: "gate", gate: "founder_release" });
    expect(t.attempt).toBe(2);
    expect(v.stats.first_pass_rate).toBe(0);
    expect(v.needs_you.map((n) => n.kind)).toContain("founder_release");
  });

  test("stages follow config roles", () => {
    const v = buildView(cfg, []);
    expect(v.stages.map((s) => s.id)).toEqual(["PLAN", "PRODUCE", "VERIFY", "RELEASE"]);
    expect(v.stages[1]!.roles[0]).toMatchObject({ id: "engineer", adapter: "pi-build", model: "github-copilot/gpt-5.3-codex" });
    expect(v.timeline).toEqual([]);
  });

  test("timeline newest first, max 50", () => {
    const v = buildView(cfg, ev("s1s2.events.jsonl"));
    expect(v.timeline[0]!.seq).toBe(14);
    expect(v.timeline.length).toBeLessThanOrEqual(50);
  });

  test("stuck is true after 31m claimed, false at 29m, submitted not stuck", () => {
    const claimedBase = {
      state_version: 1,
      attempt: 1,
      duration_ms: null,
      plan_id: "p1",
      lineage_id: null,
      role: "engineer",
      stage: "PRODUCE",
      tier: "FOUNDER",
      contract_sha256: null,
      harness: null,
      model: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
    };

    const v31 = buildView(
      cfg,
      [
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 1,
          event: "task_queued",
          task_id: "t1",
          run_id: null,
          status: "queued",
          ...claimedBase,
        },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 2,
          event: "claimed",
          task_id: "t1",
          run_id: "r1",
          status: "claimed",
          ...claimedBase,
        },
      ],
      undefined,
      new Date("2026-01-01T00:31:00.000Z"),
    );
    expect(v31.now.find((n) => n.task_id === "t1")?.stuck).toBe(true);

    const v29 = buildView(
      cfg,
      [
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 1,
          event: "task_queued",
          task_id: "t2",
          run_id: null,
          status: "queued",
          ...claimedBase,
        },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 2,
          event: "claimed",
          task_id: "t2",
          run_id: "r2",
          status: "claimed",
          ...claimedBase,
        },
      ],
      undefined,
      new Date("2026-01-01T00:29:00.000Z"),
    );
    expect(v29.now.find((n) => n.task_id === "t2")?.stuck).toBe(false);

    const vSubmitted = buildView(
      cfg,
      [
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 1,
          event: "task_queued",
          task_id: "t3",
          run_id: null,
          status: "queued",
          ...claimedBase,
        },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 2,
          event: "claimed",
          task_id: "t3",
          run_id: "r3",
          status: "claimed",
          ...claimedBase,
        },
        {
          ts: "2026-01-01T00:05:00.000Z",
          seq: 3,
          event: "submitted",
          task_id: "t3",
          run_id: "r3",
          status: "submitted",
          ...claimedBase,
        },
      ],
      undefined,
      new Date("2026-01-01T00:40:00.000Z"),
    );
    expect(vSubmitted.now.find((n) => n.task_id === "t3")?.stuck ?? false).toBe(false);
  });

  test("watch once prints view json", async () => {
    const ctx = mkCtx();
    const template = draft(ctx);
    const init = await cli(ctx, "init", "--from", template);
    expect(init.code).toBe(0);
    const r = await cli(ctx, "watch", "--once");
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { stages: unknown[]; tokens: unknown[] };
    expect(parsed.stages.length).toBe(4);
    expect(parsed.tokens).toEqual([]);
  });
});
