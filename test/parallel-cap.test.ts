import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";

const CLI = join(import.meta.dir, "../src/cli.ts");

function nextInProcess(root: string, role: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, "next", "--role", role, "--json"], { cwd: root, env: process.env });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => { out += String(d); });
    p.stderr.on("data", (d) => { err += String(d); });
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("max_active_runs enforcement", () => {
  test("blocks one of two concurrent next calls on the same PRODUCE role", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      d.budgets = { ...(d.budgets as Record<string, unknown>), max_active_runs: 1 };
    }));

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      [
        "id: p1",
        "tier: AUTO",
        "tasks:",
        "  - id: t1",
        "    role: engineer",
        "    description: First task.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "  - id: t2",
        "    role: engineer",
        "    description: Second task.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "",
      ].join("\n"),
    );

    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const results = await Promise.all([nextInProcess(ctx.root, "engineer"), nextInProcess(ctx.root, "engineer")]);
    expect(results.filter((r) => r.code === 0)).toHaveLength(1);
    expect(results.filter((r) => r.code !== 0 && errCode({ err: r.err }) === "MAX_ACTIVE_RUNS")).toHaveLength(1);
  });

  test("cap=2 allows two PRODUCE claims, then rejects the third", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      d.roles = [
        { id: "tech-lead", stage: "PLAN" },
        { id: "engineer", stage: "PRODUCE" },
        { id: "writer", stage: "PRODUCE" },
        { id: "reviewer", stage: "VERIFY" },
        { id: "releaser", stage: "RELEASE" },
      ];
      d.budgets = { ...(d.budgets as Record<string, unknown>), max_active_runs: 2 };
    }));

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      [
        "id: p1",
        "tier: AUTO",
        "tasks:",
        "  - id: eng-task",
        "    role: engineer",
        "    description: Do engineering work.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "  - id: writer-task-1",
        "    role: writer",
        "    description: Do writer work.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "  - id: writer-task-2",
        "    role: writer",
        "    description: More writer work.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "",
      ].join("\n"),
    );

    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
    expect((await cli(ctx, "next", "--role", "engineer")).code).toBe(0);
    expect((await cli(ctx, "next", "--role", "writer")).code).toBe(0);
    expect(errCode(await cli(ctx, "next", "--role", "writer"))).toBe("MAX_ACTIVE_RUNS");
  });

  test("VERIFY next is not blocked by active PRODUCE claim", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      d.budgets = { ...(d.budgets as Record<string, unknown>), max_active_runs: 1 };
    }));

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      [
        "id: p1",
        "tier: AUTO",
        "tasks:",
        "  - id: t1",
        "    role: engineer",
        "    description: First task.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "  - id: t2",
        "    role: engineer",
        "    description: Second task.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "",
      ].join("\n"),
    );

    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const first = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    writeFileSync(
      join(ctx.root, ".factory", "runs", first.run_id, "result.json"),
      `${JSON.stringify({ summary: "ok", artifacts: [] })}\n`,
    );
    expect((await cli(ctx, "submit", first.run_id)).code).toBe(0);

    expect((await cli(ctx, "next", "--role", "engineer", "--json")).code).toBe(0);

    const verifyNext = await cli(ctx, "next", "--role", "reviewer", "--json");
    expect(verifyNext.code).toBe(0);
    expect((JSON.parse(verifyNext.out) as { task: string | null }).task).toBe("p1.t1");
  });
});
