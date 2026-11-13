import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildView, failReason } from "../src/watch/model";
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

  test("fail loop ends at human gate, attempt 2, first-pass 0", () => {
    const v = buildView(cfg, ev("fail-loop.events.jsonl"));
    const t = v.tokens.find((x) => !x.task_id.startsWith("plan:"))!;
    expect(t.pos).toEqual({ at: "gate", gate: "human_release" });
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

  test("approval labels show chat vs terminal", () => {
    const base = {
      state_version: 1,
      attempt: null,
      duration_ms: null,
      plan_id: "p1",
      task_id: null,
      run_id: null,
      lineage_id: null,
      role: null,
      stage: null,
      tier: "FOUNDER",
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
    };
    const v = buildView(cfg, [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "plan_added", ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "plan_approved", approved_via: "chat", ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "plan_approved", approved_via: "tty", ...base },
    ]);
    expect(v.timeline.find((x) => x.seq === 3)?.label).toContain("approved at terminal");
    expect(v.timeline.find((x) => x.seq === 2)?.label).toContain("approved in chat");
    expect(v.timeline.find((x) => x.seq === 2)?.approved_via).toBe("chat");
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

  test("pipeline stage mapping and labels", () => {
    const base = {
      state_version: 1,
      attempt: 1,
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
    };
    const events: Envelope[] = [
      {
        ts: "2026-01-01T00:00:00.000Z",
        seq: 1,
        event: "plan_added",
        state_version: 1,
        plan_id: "p-wait",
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
      {
        ts: "2026-01-01T00:00:01.000Z",
        seq: 2,
        event: "plan_added",
        state_version: 2,
        plan_id: "p-approved",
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
      {
        ts: "2026-01-01T00:00:02.000Z",
        seq: 3,
        event: "plan_approved",
        state_version: 3,
        plan_id: "p-approved",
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
      { ts: "2026-01-01T00:01:00.000Z", seq: 4, event: "task_queued", task_id: "t-queued", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:01.000Z", seq: 5, event: "task_queued", task_id: "t-build", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:02.000Z", seq: 6, event: "claimed", task_id: "t-build", plan_id: "p-approved", run_id: "run-build", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:03.000Z", seq: 7, event: "task_queued", task_id: "t-check", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:04.000Z", seq: 8, event: "claimed", task_id: "t-check", plan_id: "p-approved", run_id: "run-check", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:05.000Z", seq: 9, event: "submitted", task_id: "t-check", plan_id: "p-approved", run_id: "run-check", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:06.000Z", seq: 10, event: "task_queued", task_id: "t-release", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:07.000Z", seq: 11, event: "claimed", task_id: "t-release", plan_id: "p-approved", run_id: "run-release", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:08.000Z", seq: 12, event: "submitted", task_id: "t-release", plan_id: "p-approved", run_id: "run-release", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:09.000Z", seq: 13, event: "verified_pass", task_id: "t-release", plan_id: "p-approved", run_id: "run-release", role: "reviewer", stage: "RELEASE", status: "verified_pass", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:10.000Z", seq: 14, event: "task_queued", task_id: "t-auto", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "AUTO", ...base },
      { ts: "2026-01-01T00:01:11.000Z", seq: 15, event: "claimed", task_id: "t-auto", plan_id: "p-approved", run_id: "run-auto", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "AUTO", ...base },
      { ts: "2026-01-01T00:01:12.000Z", seq: 16, event: "submitted", task_id: "t-auto", plan_id: "p-approved", run_id: "run-auto", role: "engineer", stage: "VERIFY", status: "submitted", tier: "AUTO", ...base },
      { ts: "2026-01-01T00:01:13.000Z", seq: 17, event: "verified_pass", task_id: "t-auto", plan_id: "p-approved", run_id: "run-auto", role: "reviewer", stage: "RELEASE", status: "verified_pass", tier: "AUTO", ...base },
      { ts: "2026-01-01T00:01:14.000Z", seq: 18, event: "task_queued", task_id: "t-done", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:15.000Z", seq: 19, event: "claimed", task_id: "t-done", plan_id: "p-approved", run_id: "run-done", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:16.000Z", seq: 20, event: "submitted", task_id: "t-done", plan_id: "p-approved", run_id: "run-done", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:17.000Z", seq: 21, event: "verified_pass", task_id: "t-done", plan_id: "p-approved", run_id: "run-done", role: "reviewer", stage: "RELEASE", status: "verified_pass", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:18.000Z", seq: 22, event: "released", task_id: "t-done", plan_id: "p-approved", run_id: "run-done", role: "releaser", stage: "RELEASE", status: "released", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:19.000Z", seq: 23, event: "task_queued", task_id: "t-blocked", plan_id: "p-approved", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:20.000Z", seq: 24, event: "claimed", task_id: "t-blocked", plan_id: "p-approved", run_id: "run-blocked", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", ...base },
      { ts: "2026-01-01T00:01:21.000Z", seq: 25, event: "blocked_founder", task_id: "t-blocked", plan_id: "p-approved", run_id: "run-blocked", role: "engineer", stage: "PRODUCE", status: "blocked_founder", tier: "FOUNDER", ...base },
    ];

    const v = buildView(cfg, events, undefined, new Date("2026-01-01T00:05:00.000Z"));
    expect(v.pipeline.planning.find((r) => r.task_id === "plan:p-wait")?.state_label).toBe("Waiting for you");
    expect(v.pipeline.planning.find((r) => r.task_id === "t-queued")?.state_label).toBe("Approved, not started");
    expect(v.pipeline.producing.find((r) => r.task_id === "t-build")?.state_label).toBe("Building");
    expect(v.pipeline.verifying.find((r) => r.task_id === "t-check")?.state_label).toBe("Checking");
    expect(v.pipeline.releasing.find((r) => r.task_id === "t-release")?.state_label).toBe("Waiting for you");
    expect(v.pipeline.releasing.find((r) => r.task_id === "t-auto")?.state_label).toBe("Releasing");
    expect(v.pipeline.released.find((r) => r.task_id === "t-done")?.state_label).toBe("Released");
    expect(v.pipeline.producing.find((r) => r.task_id === "t-blocked")?.look).toBe("blocked");
  });

  test("look flags and ordering", () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory", "runs", "run-quiet"), { recursive: true });
    mkdirSync(join(ctx.root, ".factory", "runs", "run-slow"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", "run-quiet", "worker.log"), "still running\n");
    writeFileSync(join(ctx.root, ".factory", "runs", "run-slow", "worker.log"), "working\n");
    const now = new Date("2026-01-01T00:10:00.000Z");
    const quietMtime = new Date(now.getTime() - 200_000);
    utimesSync(join(ctx.root, ".factory", "runs", "run-quiet", "worker.log"), quietMtime, quietMtime);

    const base = {
      state_version: 1,
      duration_ms: null,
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
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "hist1", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "hist1", plan_id: "p1", run_id: "r1", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "submitted", task_id: "hist1", plan_id: "p1", run_id: "r1", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:00.000Z", seq: 4, event: "task_queued", task_id: "hist2", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:01.000Z", seq: 5, event: "claimed", task_id: "hist2", plan_id: "p1", run_id: "r2", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:02.000Z", seq: 6, event: "submitted", task_id: "hist2", plan_id: "p1", run_id: "r2", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:02:00.000Z", seq: 7, event: "task_queued", task_id: "hist3", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:02:01.000Z", seq: 8, event: "claimed", task_id: "hist3", plan_id: "p1", run_id: "r3", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:02:02.000Z", seq: 9, event: "submitted", task_id: "hist3", plan_id: "p1", run_id: "r3", status: "submitted", attempt: 1, ...base },

      { ts: "2026-01-01T00:06:00.000Z", seq: 10, event: "task_queued", task_id: "quiet", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:06:01.000Z", seq: 11, event: "claimed", task_id: "quiet", plan_id: "p1", run_id: "run-quiet", status: "claimed", attempt: 1, ...base },

      { ts: "2026-01-01T00:06:20.000Z", seq: 12, event: "task_queued", task_id: "slow", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:09:56.000Z", seq: 13, event: "claimed", task_id: "slow", plan_id: "p1", run_id: "run-slow", status: "claimed", attempt: 1, ...base },

      { ts: "2026-01-01T00:07:00.000Z", seq: 14, event: "task_queued", task_id: "blocked", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:07:01.000Z", seq: 15, event: "claimed", task_id: "blocked", plan_id: "p1", run_id: "run-blocked", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:07:02.000Z", seq: 16, event: "blocked_founder", task_id: "blocked", plan_id: "p1", run_id: "run-blocked", status: "blocked_founder", attempt: 1, ...base },
    ];

    const v = buildView(cfg, events, undefined, now, { root: ctx.root });
    expect(v.pipeline.producing.find((r) => r.task_id === "quiet")?.look).toBe("quiet");
    expect(v.pipeline.producing.find((r) => r.task_id === "slow")?.look).toBe("slow");
    expect(v.pipeline.producing.find((r) => r.task_id === "blocked")?.look).toBe("blocked");
    expect(v.pipeline.producing.slice(0, 3).map((r) => r.task_id)).toEqual(["blocked", "quiet", "slow"]);
  });

  test("unblocked event returns task to PRODUCE inbox and clears blocked attention", () => {
    const base = {
      state_version: 1,
      duration_ms: null,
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
    const v = buildView(cfg, [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "t-unblock", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "t-unblock", plan_id: "p1", run_id: "run-u", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "blocked_founder", task_id: "t-unblock", plan_id: "p1", run_id: "run-u", status: "blocked_founder", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:03.000Z", seq: 4, event: "unblocked", task_id: "t-unblock", plan_id: "p1", run_id: "run-u", status: "queued", attempt: 1, approved_via: "chat", ...base },
    ]);

    expect(v.tokens.find((t) => t.task_id === "t-unblock")?.pos).toEqual({ at: "stage_inbox", stage: "PRODUCE" });
    expect(v.needs_you.some((n) => n.id === "t-unblock")).toBe(false);
    expect(v.pipeline.producing.find((r) => r.task_id === "t-unblock")?.look).not.toBe("blocked");
    expect(v.timeline.find((t) => t.seq === 4)?.label).toContain("unblocked -> queued in chat");
  });

  test("needs_you blocked reason includes fail count and check id", () => {
    const ctx = mkCtx();
    const runDir = join(ctx.root, ".factory", "runs", "run2");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [] }));

    const base = {
      state_version: 1,
      duration_ms: null,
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
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "s20", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "s20", plan_id: "p1", run_id: "run1", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "submitted", task_id: "s20", plan_id: "p1", run_id: "run1", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:03.000Z", seq: 4, event: "verified_fail", task_id: "s20", plan_id: "p1", run_id: "run1", status: "verified_fail", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:04.000Z", seq: 5, event: "requeued", task_id: "s20", plan_id: "p1", run_id: "run1", status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:05.000Z", seq: 6, event: "claimed", task_id: "s20", plan_id: "p1", run_id: "run2", status: "claimed", attempt: 2, ...base },
      { ts: "2026-01-01T00:00:06.000Z", seq: 7, event: "submitted", task_id: "s20", plan_id: "p1", run_id: "run2", status: "submitted", attempt: 2, ...base },
      { ts: "2026-01-01T00:00:07.000Z", seq: 8, event: "verified_fail", task_id: "s20", plan_id: "p1", run_id: "run2", status: "verified_fail", attempt: 2, ...base },
      { ts: "2026-01-01T00:00:08.000Z", seq: 9, event: "blocked_founder", task_id: "s20", plan_id: "p1", run_id: "run2", status: "blocked_founder", attempt: 2, ...base },
    ];

    const v = buildView(cfg, events, undefined, new Date("2026-01-01T00:10:00.000Z"), { root: ctx.root });
    const row = v.needs_you.find((n) => n.id === "s20");
    expect(row?.reason).toContain("failed 2 times");
    expect(row?.reason).toContain("pr-gates");
    expect(row?.command).toContain("See .factory/runs/run2/");
  });

  test("metrics and models", () => {
    const ctx = mkCtx();
    const now = new Date("2026-01-15T12:00:00.000Z");

    mkdirSync(join(ctx.root, ".factory", "runs", "m1"), { recursive: true });
    mkdirSync(join(ctx.root, ".factory", "runs", "m2"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", "m1", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [{ id: "rubric-a", score: 0 }] }));
    writeFileSync(join(ctx.root, ".factory", "runs", "m2", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [] }));

    const base = {
      state_version: 1,
      duration_ms: null,
      lineage_id: null,
      contract_sha256: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };

    const events: Envelope[] = [
      { ts: "2026-01-14T10:00:00.000Z", seq: 1, event: "task_queued", task_id: "eng-pass", plan_id: "p1", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:01.000Z", seq: 2, event: "claimed", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:02.000Z", seq: 3, event: "submitted", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:03.000Z", seq: 4, event: "verified_pass", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "reviewer", stage: "VERIFY", status: "verified_pass", tier: "FOUNDER", attempt: 1, harness: "pi-review", model: "m-rev", ...base },
      { ts: "2026-01-14T10:00:04.000Z", seq: 5, event: "released", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "releaser", stage: "RELEASE", status: "released", tier: "FOUNDER", attempt: 1, harness: "pi-release", model: "m-rel", ...base },

      { ts: "2026-01-13T10:00:00.000Z", seq: 6, event: "task_queued", task_id: "eng-fail", plan_id: "p1", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng-2", ...base },
      { ts: "2026-01-13T10:00:01.000Z", seq: 7, event: "claimed", task_id: "eng-fail", plan_id: "p1", run_id: "m2", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng-2", ...base },
      { ts: "2026-01-13T10:00:02.000Z", seq: 8, event: "submitted", task_id: "eng-fail", plan_id: "p1", run_id: "m2", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng-2", ...base },
      { ts: "2026-01-13T10:00:03.000Z", seq: 9, event: "verified_fail", task_id: "eng-fail", plan_id: "p1", run_id: "m2", role: "reviewer", stage: "VERIFY", status: "verified_fail", tier: "FOUNDER", attempt: 1, harness: "pi-review", model: "m-rev", ...base },
      { ts: "2026-01-13T10:00:04.000Z", seq: 10, event: "released", task_id: "other", plan_id: "p1", run_id: "m3", role: "releaser", stage: "RELEASE", status: "released", tier: "FOUNDER", attempt: 1, harness: "pi-release", model: "m-rel", ...base },
    ];

    const v = buildView(cfg, events, undefined, now, { root: ctx.root });
    expect(v.metrics.shipped_per_day.length).toBe(14);
    expect(v.metrics.shipped_per_day.reduce((a, b) => a + b, 0)).toBe(2);
    expect(v.metrics.first_pass_rate).toBe(v.stats.first_pass_rate);
    expect(v.metrics.top_failing_checks[0]).toEqual({ id: "pr-gates", count: 2 });

    const engineerRows = v.models.filter((m) => m.role === "engineer");
    expect(engineerRows.length).toBeGreaterThan(0);
    const attempts = engineerRows.reduce((sum, r) => sum + r.attempts, 0);
    expect(attempts).toBe(2);
  });

  test("AC-1 models split builder/checker by harness+model", () => {
    const base = {
      state_version: 1,
      duration_ms: null,
      lineage_id: null,
      contract_sha256: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };

    const events: Envelope[] = [
      { ts: "2026-01-14T10:00:00.000Z", seq: 1, event: "task_queued", task_id: "eng-pass", plan_id: "p1", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:01.000Z", seq: 2, event: "claimed", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:02.000Z", seq: 3, event: "submitted", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:03.000Z", seq: 4, event: "verified_fail", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "VERIFY", status: "verified_fail", tier: "FOUNDER", attempt: 1, harness: "pi-review", model: null, ...base },
      { ts: "2026-01-14T10:00:04.000Z", seq: 5, event: "verified_pass", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "VERIFY", status: "verified_pass", tier: "FOUNDER", attempt: 1, harness: "pi-review", model: null, ...base },
      { ts: "2026-01-14T10:00:05.000Z", seq: 6, event: "requeued", task_id: "eng-pass", plan_id: "p1", run_id: "m1", role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:06.000Z", seq: 7, event: "claimed", task_id: "eng-pass", plan_id: "p1", run_id: "m2", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", attempt: 2, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:07.000Z", seq: 8, event: "submitted", task_id: "eng-pass", plan_id: "p1", run_id: "m2", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", attempt: 2, harness: "pi-build", model: "m-eng", ...base },
      { ts: "2026-01-14T10:00:08.000Z", seq: 9, event: "verified_pass", task_id: "eng-pass", plan_id: "p1", run_id: "m2", role: "engineer", stage: "VERIFY", status: "verified_pass", tier: "FOUNDER", attempt: 2, harness: "pi-review", model: null, ...base },
    ];

    const v = buildView(cfg, events);
    const builder = v.models.find((m) => m.role === "engineer" && m.adapter === "pi-build" && m.model === "m-eng");
    const checker = v.models.find((m) => m.role === "reviewer" && m.adapter === "pi-review" && m.model === "github-copilot/claude-sonnet-5.5");

    expect(builder).toBeDefined();
    expect(builder?.attempts).toBe(2);
    expect((builder?.pass ?? 0) + (builder?.fail ?? 0)).toBeLessThanOrEqual(builder?.attempts ?? 0);

    expect(checker).toBeDefined();
    expect(checker?.attempts).toBe(3);
    expect(checker?.pass).toBe(2);
    expect(checker?.fail).toBe(1);
  });

  test("AC-7 daemon paused view + failReason parity", () => {
    const ctx = mkCtx();
    const base = {
      state_version: 1,
      duration_ms: null,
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
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "reason-task", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "reason-task", plan_id: "p1", run_id: "reason-run", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "submitted", task_id: "reason-task", plan_id: "p1", run_id: "reason-run", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:03.000Z", seq: 4, event: "verified_fail", task_id: "reason-task", plan_id: "p1", run_id: "reason-run", status: "verified_fail", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:04.000Z", seq: 5, event: "blocked_founder", task_id: "reason-task", plan_id: "p1", run_id: "reason-run", status: "blocked_founder", attempt: 1, ...base },
    ];

    const runDir = join(ctx.root, ".factory", "runs", "reason-run");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [] }));

    const vNoPause = buildView(cfg, events, undefined, new Date("2026-01-01T00:10:00.000Z"), { root: ctx.root });
    expect(vNoPause.daemon?.paused).toBeNull();

    const daemonPath = join(ctx.root, ".factory", "daemon.json");
    writeFileSync(daemonPath, JSON.stringify({
      pid: 1,
      started_at: "2026-01-01T00:00:00.000Z",
      last_tick_at: "2026-01-01T00:09:00.000Z",
      ticks: 9,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
      roles: {},
      paused: "BUDGET_EXCEEDED",
    }));
    const vBudget = buildView(cfg, events, undefined, new Date("2026-01-01T00:10:00.000Z"), { root: ctx.root });
    expect(vBudget.daemon?.paused).toEqual({ reason: "BUDGET_EXCEEDED", roles: [] });

    writeFileSync(daemonPath, JSON.stringify({
      pid: 1,
      started_at: "2026-01-01T00:00:00.000Z",
      last_tick_at: "2026-01-01T00:09:00.000Z",
      ticks: 9,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
      roles: {
        engineer: { failures: 5, next_at: null, paused: "REPEATED_FAILURES" },
      },
      paused: null,
    }));
    const vRolePause = buildView(cfg, events, undefined, new Date("2026-01-01T00:10:00.000Z"), { root: ctx.root });
    expect(vRolePause.daemon?.paused).toEqual({ reason: "REPEATED_FAILURES", roles: [{ id: "engineer", failures: 5 }] });

    const reasonFromExport = failReason(ctx.root, "reason-run", "fallback");
    const reasonFromNeedsYou = vRolePause.needs_you.find((n) => n.id === "reason-task")?.reason ?? "";
    expect(reasonFromNeedsYou).toContain(reasonFromExport);
  });

  test("AC-4 latest hides bare worker event tokens", () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory", "runs", "run-latest"), { recursive: true });
    writeFileSync(
      join(ctx.root, ".factory", "runs", "run-latest", "worker.log"),
      [
        '{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/x.ts"}}',
        '{"type":"tool_execution_update"}',
      ].join("\n"),
    );

    const base = {
      state_version: 1,
      duration_ms: null,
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
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "latest", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "latest", plan_id: "p1", run_id: "run-latest", status: "claimed", attempt: 1, ...base },
    ];

    const v = buildView(cfg, events, undefined, new Date("2026-01-01T00:01:00.000Z"), { root: ctx.root });
    expect(v.pipeline.producing.find((r) => r.task_id === "latest")?.latest).toBe("edit src/x.ts");
  });

  test("AC-2 pipeline row model sticks to claimed model", () => {
    const base = {
      state_version: 1,
      duration_ms: null,
      lineage_id: null,
      contract_sha256: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };

    const events: Envelope[] = [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "t1", plan_id: "p1", run_id: null, role: "engineer", stage: "PRODUCE", status: "queued", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "github-copilot/gpt-5.3-codex", ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "t1", plan_id: "p1", run_id: "r1", role: "engineer", stage: "PRODUCE", status: "claimed", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "github-copilot/gpt-5.3-codex", ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "submitted", task_id: "t1", plan_id: "p1", run_id: "r1", role: "engineer", stage: "VERIFY", status: "submitted", tier: "FOUNDER", attempt: 1, harness: "pi-build", model: "github-copilot/gpt-5.3-codex", ...base },
      { ts: "2026-01-01T00:00:03.000Z", seq: 4, event: "verified_pass", task_id: "t1", plan_id: "p1", run_id: "r1", role: "engineer", stage: "VERIFY", status: "verified_pass", tier: "FOUNDER", attempt: 1, harness: "pi-review", model: "github-copilot/claude-sonnet-5.5", ...base },
    ];

    const v = buildView(cfg, events);
    const row = v.pipeline.releasing.find((r) => r.task_id === "t1");
    expect(row?.role).toBe("engineer");
    expect(row?.model).toBe("github-copilot/gpt-5.3-codex");
  });

  test("AC-5 released row includes build/check durations", () => {
    const base = {
      state_version: 1,
      duration_ms: null,
      lineage_id: null,
      role: "engineer",
      stage: "PRODUCE",
      tier: "FOUNDER",
      contract_sha256: null,
      harness: "pi-build",
      model: "github-copilot/gpt-5.3-codex",
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      merged_externally: null,
      head_matches: null,
    };

    const events: Envelope[] = [
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "t-released", plan_id: "p1", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "t-released", plan_id: "p1", run_id: "run-r", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:04:34.000Z", seq: 3, event: "submitted", task_id: "t-released", plan_id: "p1", run_id: "run-r", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:05:51.000Z", seq: 4, event: "verified_pass", task_id: "t-released", plan_id: "p1", run_id: "run-r", status: "verified_pass", attempt: 1, ...base, harness: "pi-review", model: "github-copilot/claude-sonnet-5.5" },
      { ts: "2026-01-01T00:05:52.000Z", seq: 5, event: "released", task_id: "t-released", plan_id: "p1", run_id: "run-r", status: "released", attempt: 1, ...base, role: "releaser", stage: "RELEASE", harness: null, model: null },
      { ts: "2026-01-01T00:06:00.000Z", seq: 6, event: "released", task_id: "t-missing", plan_id: "p2", run_id: "run-m", status: "released", attempt: 1, ...base, role: "releaser", stage: "RELEASE", harness: null, model: null },
    ];

    const v = buildView(cfg, events, undefined, new Date("2026-01-01T00:10:00.000Z"));
    expect(v.pipeline.released.find((r) => r.task_id === "t-released")?.build_ms).toBe(273000);
    expect(v.pipeline.released.find((r) => r.task_id === "t-released")?.verify_ms).toBe(77000);
    expect(v.pipeline.released.find((r) => r.task_id === "t-missing")?.build_ms ?? null).toBeNull();
    expect(v.pipeline.released.find((r) => r.task_id === "t-missing")?.verify_ms ?? null).toBeNull();
  });

  test("AC-3 blocked and verified-pass tasks can be superseded by later released plan", () => {
    const base = {
      state_version: 1,
      duration_ms: null,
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
      { ts: "2026-01-01T00:00:00.000Z", seq: 1, event: "task_queued", task_id: "s20-x", plan_id: "s20-alpha", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:01.000Z", seq: 2, event: "claimed", task_id: "s20-x", plan_id: "s20-alpha", run_id: "run-s20", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:02.000Z", seq: 3, event: "blocked_founder", task_id: "s20-x", plan_id: "s20-alpha", run_id: "run-s20", status: "blocked_founder", attempt: 1, ...base },

      { ts: "2026-01-01T00:00:10.000Z", seq: 4, event: "task_queued", task_id: "s26b-x", plan_id: "s26b-alpha", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:11.000Z", seq: 5, event: "claimed", task_id: "s26b-x", plan_id: "s26b-alpha", run_id: "run-s26b", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:12.000Z", seq: 6, event: "submitted", task_id: "s26b-x", plan_id: "s26b-alpha", run_id: "run-s26b", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:00:13.000Z", seq: 7, event: "verified_pass", task_id: "s26b-x", plan_id: "s26b-alpha", run_id: "run-s26b", status: "verified_pass", attempt: 1, ...base },

      { ts: "2026-01-01T00:01:00.000Z", seq: 8, event: "task_queued", task_id: "s20r2-x", plan_id: "s20r2-alpha", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:01.000Z", seq: 9, event: "claimed", task_id: "s20r2-x", plan_id: "s20r2-alpha", run_id: "run-s20r2", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:02.000Z", seq: 10, event: "submitted", task_id: "s20r2-x", plan_id: "s20r2-alpha", run_id: "run-s20r2", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:03.000Z", seq: 11, event: "verified_pass", task_id: "s20r2-x", plan_id: "s20r2-alpha", run_id: "run-s20r2", status: "verified_pass", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:04.000Z", seq: 12, event: "released", task_id: "s20r2-x", plan_id: "s20r2-alpha", run_id: "run-s20r2", status: "released", attempt: 1, ...base },

      { ts: "2026-01-01T00:01:10.000Z", seq: 13, event: "task_queued", task_id: "s26b2-x", plan_id: "s26b2-alpha", run_id: null, status: "queued", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:11.000Z", seq: 14, event: "claimed", task_id: "s26b2-x", plan_id: "s26b2-alpha", run_id: "run-s26b2", status: "claimed", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:12.000Z", seq: 15, event: "submitted", task_id: "s26b2-x", plan_id: "s26b2-alpha", run_id: "run-s26b2", status: "submitted", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:13.000Z", seq: 16, event: "verified_pass", task_id: "s26b2-x", plan_id: "s26b2-alpha", run_id: "run-s26b2", status: "verified_pass", attempt: 1, ...base },
      { ts: "2026-01-01T00:01:14.000Z", seq: 17, event: "released", task_id: "s26b2-x", plan_id: "s26b2-alpha", run_id: "run-s26b2", status: "released", attempt: 1, ...base },
    ];

    const v = buildView(cfg, events, undefined, new Date("2026-01-01T00:03:00.000Z"));
    expect(v.needs_you.find((n) => n.id === "s20-x")).toBeUndefined();
    expect(v.pipeline.released.find((r) => r.task_id === "s20-x")?.state_label).toBe("Superseded by s20r2-x");

    expect(v.needs_you.find((n) => n.id === "s26b-x")).toBeUndefined();
    expect(v.pipeline.releasing.find((r) => r.task_id === "s26b-x")).toBeUndefined();
    expect(v.pipeline.released.find((r) => r.task_id === "s26b-x")?.state_label).toBe("Superseded by s26b2-x");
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
