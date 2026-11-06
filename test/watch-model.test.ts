import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildView } from "../src/watch/model";
import { validateConfig } from "../src/config";
import { cli, mkCtx } from "./helpers";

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
    const first = ev("s1s2.events.jsonl")[0];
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

  test("median verify time uses submitted->verified", () => {
    const v = buildView(cfg, ev("s1s2.events.jsonl"));
    expect(v.stats.median_verify_ms).toBe((34966 + 62366) / 2);
  });

  test("approved plan without tasks gets plan token in produce inbox", () => {
    const lines = ev("s1s2.events.jsonl").slice(0, 2);
    const v = buildView(cfg, lines);
    expect(v.tokens.find((t) => t.task_id === "plan:s1-doctor-root")?.pos).toEqual({ at: "stage_inbox", stage: "PRODUCE" });
  });

  test("founder gate command includes run_id", () => {
    const v = buildView(cfg, ev("fail-loop.events.jsonl"));
    const need = v.needs_you.find((n) => n.kind === "founder_release");
    expect(need?.command).toBe("efk release f1-fail-loop.build-a2");
  });

  test("watch --once prints json view", async () => {
    const ctx = mkCtx();
    const initRes = await cli(ctx, "init", "--from", "templates/draft.example.yaml");
    expect(initRes.code).toBe(0);
    const r = await cli(ctx, "watch", "--once");
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { stages: unknown[]; tokens: unknown[] };
    expect(parsed.stages.length).toBe(4);
    expect(parsed.tokens).toEqual([]);
  });
});
