import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildView } from "../src/watch/model";
import type { Envelope } from "../src/events";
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
    const blockedAction = v.needs_you.find((n) => n.id === t.task_id);
    expect(blockedAction?.kind).toBe("attention");
    expect(blockedAction?.command).toContain("See .factory/runs/");
    expect(blockedAction?.command).not.toContain("efk release");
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
      merged_externally: null,
      head_matches: null,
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

  test("needs_you commands vary by waiting status", () => {
    const base = {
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
      merged_externally: null,
      head_matches: null,
    };

    const events: Envelope[] = [
      {
        ts: "2026-01-01T00:00:00.000Z",
        seq: 1,
        event: "plan_added",
        state_version: 1,
        plan_id: "plan-wait",
        task_id: null,
        run_id: null,
        role: null,
        stage: null,
        status: null,
        tier: "FOUNDER",
        attempt: null,
        duration_ms: null,
        lineage_id: null,
        contract_sha256: null,
        harness: null,
        model: null,
        gate_status: null,
        error_code: null,
        missing_capability: null,
        artifacts_sha256: null,
        merged_externally: null,
        head_matches: null,
      },
      { ts: "2026-01-01T00:01:00.000Z", seq: 2, event: "task_queued", task_id: "t-release", run_id: null, status: "queued", ...base },
      { ts: "2026-01-01T00:02:00.000Z", seq: 3, event: "claimed", task_id: "t-release", run_id: "run-release", status: "claimed", ...base },
      { ts: "2026-01-01T00:03:00.000Z", seq: 4, event: "submitted", task_id: "t-release", run_id: "run-release", status: "submitted", ...base },
      { ts: "2026-01-01T00:04:00.000Z", seq: 5, event: "verified_pass", task_id: "t-release", run_id: "run-release", status: "verified_pass", ...base },
      { ts: "2026-01-01T00:04:30.000Z", seq: 6, event: "task_queued", task_id: "t-blocked", run_id: null, status: "queued", ...base },
      { ts: "2026-01-01T00:04:40.000Z", seq: 7, event: "claimed", task_id: "t-blocked", run_id: "run-blocked", status: "claimed", ...base },
      {
        ts: "2026-01-01T00:05:00.000Z",
        seq: 8,
        event: "blocked",
        task_id: "t-blocked",
        run_id: "run-blocked",
        status: "blocked",
        ...base,
        error_code: "CAP_MISSING",
      },
      { ts: "2026-01-01T00:05:10.000Z", seq: 9, event: "task_queued", task_id: "t-founder", run_id: null, status: "queued", ...base },
      { ts: "2026-01-01T00:05:20.000Z", seq: 10, event: "claimed", task_id: "t-founder", run_id: "run-founder", status: "claimed", ...base },
      {
        ts: "2026-01-01T00:06:00.000Z",
        seq: 11,
        event: "blocked_founder",
        task_id: "t-founder",
        run_id: "run-founder",
        status: "blocked_founder",
        ...base,
        error_code: "FOUNDER_REQUIRED",
      },
    ];

    const v = buildView(cfg, events);
    expect(v.needs_you.find((n) => n.id === "plan-wait")?.command).toBe("efk approve plan-wait");
    expect(v.needs_you.find((n) => n.id === "t-release")?.command).toBe("efk release run-release");

    const blocked = v.needs_you.find((n) => n.id === "t-blocked");
    expect(blocked?.kind).toBe("attention");
    expect(blocked?.command).toContain("See .factory/runs/run-blocked/");
    expect(blocked?.command).toContain("CAP_MISSING");
    expect(blocked?.command).not.toContain("efk release");

    const founderBlocked = v.needs_you.find((n) => n.id === "t-founder");
    expect(founderBlocked?.kind).toBe("attention");
    expect(founderBlocked?.command).toContain("See .factory/runs/run-founder/");
    expect(founderBlocked?.command).toContain("FOUNDER_REQUIRED");
    expect(founderBlocked?.command).not.toContain("efk release");
  });

  test("verified_pass AUTO tier does not request release", () => {
    const base = {
      state_version: 1,
      attempt: 1,
      duration_ms: null,
      plan_id: "p2",
      lineage_id: null,
      role: "engineer",
      stage: "PRODUCE",
      tier: "AUTO",
      contract_sha256: null,
      harness: null,
      model: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };
    const v = buildView(cfg, [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "t-auto", run_id: null, status: "queued", ...base },
      { ts: "2026-01-01T00:01:00.000Z", seq: 2, event: "claimed", task_id: "t-auto", run_id: "run-auto", status: "claimed", ...base },
      { ts: "2026-01-01T00:02:00.000Z", seq: 3, event: "submitted", task_id: "t-auto", run_id: "run-auto", status: "submitted", ...base },
      { ts: "2026-01-01T00:03:00.000Z", seq: 4, event: "verified_pass", task_id: "t-auto", run_id: "run-auto", status: "verified_pass", ...base },
    ]);
    expect(v.needs_you.find((n) => n.id === "t-auto")).toBeUndefined();
  });

  test("shipped counts distinct tasks with released event across log", () => {
    const base = {
      state_version: 1,
      attempt: 1,
      duration_ms: null,
      plan_id: "p3",
      lineage_id: null,
      role: "releaser",
      stage: "RELEASE",
      tier: "FOUNDER",
      contract_sha256: null,
      harness: null,
      model: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };
    const v = buildView(cfg, [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "released", task_id: "t1", run_id: "r1", status: "released", ...base },
      { ts: "2026-01-01T00:01:00.000Z", seq: 2, event: "released", task_id: "t2", run_id: "r2", status: "released", ...base },
      { ts: "2026-01-01T00:02:00.000Z", seq: 3, event: "released", task_id: "t3", run_id: "r3", status: "released", ...base },
      { ts: "2026-01-01T00:03:00.000Z", seq: 4, event: "requeued", task_id: "t1", run_id: "r1", status: "queued", ...base },
    ]);
    expect(v.stats.shipped).toBe(3);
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
