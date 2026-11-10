import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";

describe("max_active_runs enforcement", () => {
  test("enforces cap for PRODUCE claims across roles in next()", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      d.roles = [
        { id: "tech-lead", stage: "PLAN" },
        { id: "engineer", stage: "PRODUCE" },
        { id: "writer", stage: "PRODUCE" },
        { id: "reviewer", stage: "VERIFY" },
        { id: "releaser", stage: "RELEASE" },
      ];
      d.budgets = { ...(d.budgets as Record<string, unknown>), max_active_runs: 1 };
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
        "  - id: writer-task",
        "    role: writer",
        "    description: Do writer work.",
        "    checks: [tests-pass]",
        "    rubric:",
        "      - { id: R1, criterion: Done. }",
        "",
      ].join("\n"),
    );

    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
    expect((await cli(ctx, "next", "--role", "engineer")).code).toBe(0);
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
