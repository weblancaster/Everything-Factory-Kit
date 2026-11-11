import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditText } from "../src/audit";
import { parseYaml } from "../src/config";
import type { Envelope } from "../src/events";
import { MIN_CLUSTER, proposal } from "../src/improve";
import { cli, draft, env, errCode, mkCtx } from "./helpers";

const at = "2026-11-08T20:15:00.000Z";
const hot = [
  { key: "check:pr-gates: unknown", count: 3, runs: ["a", "b", "c"], last_ts: "2026-01-01T00:00:00.000Z", stale: false },
  { key: "criterion:AC-1", count: 1, runs: ["d"], last_ts: "2026-01-01T00:00:00.000Z", stale: false },
];

const writeEvents = (path: string, events: Envelope[]) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};

describe("improve proposal", () => {
  test("AC-1: id is unique per minute, tier FOUNDER, no hard-coded checks", () => {
    const p = proposal(at, "engineer", hot, [])!;
    expect(p.id).toBe("improve-20261108-2015");
    expect(p.yaml).toContain("tier: FOUNDER");
    expect(p.yaml).not.toContain("checks:");
  });

  test("AC-2: one rubric entry per hot cluster plus audit-clean, parsed by the real YAML parser", () => {
    const y = parseYaml(proposal(at, "engineer", hot, [{ file: "FACTORY.md", line: 4, code: "RITUAL", text: "Think step by step." }])!.yaml, "t") as any;
    const task = y.tasks[0];
    expect(task.role).toBe("engineer");
    expect(task.rubric.map((r: any) => r.id)).toEqual(["AC-1", "AC-2"]);
    expect(task.rubric[0].criterion).toContain("check:pr-gates");
    expect(task.rubric[1].criterion).toContain("efk audit");
    expect(task.description).toContain("FACTORY.md:4 RITUAL");
    expect(task.description).toContain("Every AC-n has a test or command output named AC-n");
    expect(task.description).not.toContain("criterion:AC-1 (1");
  });

  test("AC-2b: proposal description audits clean", () => {
    const y = parseYaml(proposal(at, "engineer", hot, [{ file: "FACTORY.md", line: 4, code: "RITUAL", text: "Think step by step." }])!.yaml, "t") as any;
    const task = y.tasks[0] as { description: string };
    expect(auditText("p", task.description).some((f) => f.code === "RITUAL")).toBe(false);
  });

  test("AC-3: nothing to propose returns null", () => {
    expect(proposal(at, "engineer", [{ key: "x", count: 1, runs: ["a"], last_ts: "2026-01-01T00:00:00.000Z", stale: false }], [])).toBeNull();
  });

  test("AC-3b: window with only rejections produces a proposal with Human rejections and rubric", () => {
    const p = proposal(at, "engineer", [], [], [
      { id: "p1", kind: "plan", reason: "scope too large" },
      { id: "p1.build", kind: "release", reason: "missing tests" },
    ])!;
    expect(p).not.toBeNull();
    const y = parseYaml(p.yaml, "t") as any;
    expect(y.tier).toBe("FOUNDER");
    const task = y.tasks[0];
    expect(task.description).toContain("## Human rejections");
    expect(task.description).toContain("- p1: scope too large");
    expect(task.description).toContain("- p1.build: missing tests");
    expect(task.rubric).toHaveLength(2);
    expect(task.rubric[0].id).toBe("AC-1");
    expect(task.rubric[0].criterion).toBe("p1: rejection reason addressed in workflow intent, role prompt or rubric; cited file:line");
    expect(task.rubric[1].id).toBe("AC-2");
    expect(task.rubric[1].criterion).toBe("p1.build: rejection reason addressed in workflow intent, role prompt or rubric; cited file:line");
  });
});

describe("improve CLI", () => {
  test("AC-4: two verified_fail pr-gates runs produce a proposal that plan add accepts and board keeps unapproved", async () => {
    const ctx = mkCtx({ now: () => new Date(at) });
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "claimed", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(2, "verified_fail", { run_id: "p.build-a1", task_id: "p.build" }),
      env(3, "claimed", { run_id: "p.build-a2", task_id: "p.build", plan_id: "p", attempt: 2 }),
      env(4, "verified_fail", { run_id: "p.build-a2", task_id: "p.build" }),
    ]);

    mkdirSync(join(ctx.root, ".factory/runs/p.build-a1"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a1/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    mkdirSync(join(ctx.root, ".factory/runs/p.build-a2"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a2/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');

    const improved = await cli(ctx, "improve");
    expect(improved.code).toBe(0);
    const out = JSON.parse(improved.out) as { proposal: string | null };
    expect(typeof out.proposal).toBe("string");
    const proposalRel = out.proposal as string;
    const proposalAbs = join(ctx.root, proposalRel);
    expect(existsSync(proposalAbs)).toBe(true);

    const added = await cli(ctx, "plan", "add", proposalAbs);
    expect(added.code).toBe(0);
    const planId = (JSON.parse(added.out) as { plan_id: string }).plan_id;

    const board = JSON.parse((await cli(ctx, "board")).out) as {
      plans: Record<string, { approved_at: string | null }>;
      tasks: Record<string, { plan_id: string; status: string }>;
    };
    expect(board.plans[planId]?.approved_at).toBeNull();
    expect(Object.values(board.tasks).some((t) => t.plan_id === planId && t.status === "queued")).toBe(false);
  });

  test("AC-4b: scorer clusters are fed into improve", async () => {
    const ctx = mkCtx({ now: () => new Date(at) });
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "scored", { scorer_id: "generic-padding", run_id: "p.build-a1", flagged: true }),
      env(2, "scored", { scorer_id: "generic-padding", run_id: "p.build-a2", flagged: true }),
    ]);

    const improved = await cli(ctx, "improve");
    expect(improved.code).toBe(0);
    const out = JSON.parse(improved.out) as { proposal: string | null };
    expect(typeof out.proposal).toBe("string");
    const yaml = readFileSync(join(ctx.root, out.proposal as string), "utf8");
    expect(yaml).toContain("scorer:generic-padding");
  });

  test("AC-5: clean fixture returns proposal null and does not create .factory/proposals", async () => {
    const ctx = mkCtx({ now: () => new Date(at) });
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    const r = await cli(ctx, "improve");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { proposal: string | null }).proposal).toBeNull();
    expect(existsSync(join(ctx.root, ".factory/proposals"))).toBe(false);
  });

  test("AC-6: second improve in the same minute returns PROPOSAL_EXISTS", async () => {
    const ctx = mkCtx({ now: () => new Date(at) });
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);

    writeEvents(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "claimed", { run_id: "p.build-a1", task_id: "p.build", plan_id: "p", attempt: 1 }),
      env(2, "verified_fail", { run_id: "p.build-a1", task_id: "p.build" }),
      env(3, "claimed", { run_id: "p.build-a2", task_id: "p.build", plan_id: "p", attempt: 2 }),
      env(4, "verified_fail", { run_id: "p.build-a2", task_id: "p.build" }),
    ]);
    mkdirSync(join(ctx.root, ".factory/runs/p.build-a1"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a1/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');
    mkdirSync(join(ctx.root, ".factory/runs/p.build-a2"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p.build-a2/verdict.json"), '{"l1":[{"id":"pr-gates","code":1}],"l2":[]}');

    expect((await cli(ctx, "improve")).code).toBe(0);
    const second = await cli(ctx, "improve");
    expect(second.code).toBe(1);
    expect(errCode(second)).toBe("PROPOSAL_EXISTS");
  });
});

test("AC-7: docs and help list audit, introspect, improve", async () => {
  const reference = readFileSync(join(import.meta.dir, "..", "docs/reference.md"), "utf8");
  expect(reference).toContain("audit");
  expect(reference).toContain("introspect");
  expect(reference).toContain("improve");

  const help = await cli(mkCtx(), "--help");
  expect(help.code).toBe(0);
  expect(help.out).toContain("improve [--since ISO] [--all]     write a draft improvement plan to .factory/proposals/ (never approves)");
});

test("AC-8: improve module exports are available", () => {
  expect(typeof proposal).toBe("function");
  expect(MIN_CLUSTER).toBe(2);
});
