import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { parsePlan } from "../src/plan";
import { loadConfig } from "../src/config";

const sampleWorkflow = [
  "## Monthly sale",
  "Trigger: First Monday",
  "Steps:",
  "1. Draft page",
  "2. Draft email",
  "Checked by: owner",
  "Done when: approved",
  "Ships to: website + email",
  "Source: doc:Playbook",
  "",
].join("\n");

describe("self-46: workflow intent in capsules", () => {
  test("plan parsing: accepts valid workflow and rejects invalid format", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const cfg = loadConfig(ctx);

    const validYaml = `
id: plan-wf
tasks:
  - id: t1
    role: engineer
    description: Do task 1
    workflow: monthly-sale
`;
    const plan = parsePlan(validYaml, cfg);
    expect(plan.tasks[0]?.workflow).toBe("monthly-sale");

    const invalidYaml = `
id: plan-wf-bad
tasks:
  - id: t1
    role: engineer
    description: Do task 1
    workflow: Monthly_Sale!
`;
    expect(() => parsePlan(invalidYaml, cfg)).toThrow("invalid workflow name");
  });

  test("efk plan add: rejects unknown workflow with PLAN_INVALID and remediation", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(
      planPath,
      `id: plan-wf\ntasks:\n  - id: t1\n    role: engineer\n    description: Test task\n    workflow: monthly-sale\n`,
    );

    const r = await cli(ctx, "plan", "add", planPath);
    expect(errCode(r)).toBe("PLAN_INVALID");
    expect(r.err).toContain("task t1: unknown workflow monthly-sale");
    expect(r.err).toContain("Run `efk import-workflows` first.");
  });

  test("producer next: copies workflow to intent.md and inserts Intent section into capsule", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);

    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(
      planPath,
      `id: plan-wf\ntasks:\n  - id: t1\n    role: engineer\n    description: Task description line.\n    workflow: monthly-sale\n`,
    );
    await cli(ctx, "plan", "add", planPath);
    await cli(ctx, "approve", "plan-wf");

    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(nextRes.code).toBe(0);
    const nextJson = JSON.parse(nextRes.out) as { task: string; run_id: string; capsule: string };
    expect(nextJson.task).toBe("plan-wf.t1");

    const runId = nextJson.run_id;
    const intentFile = join(ctx.root, ".factory/runs", runId, "intent.md");
    expect(existsSync(intentFile)).toBe(true);
    const wfExpected = readFileSync(join(ctx.root, ".factory/workflows/monthly-sale.md"), "utf8");
    expect(readFileSync(intentFile, "utf8")).toBe(wfExpected);

    const capsuleContent = readFileSync(join(ctx.root, nextJson.capsule), "utf8");
    expect(capsuleContent).toContain("Task description line.");
    expect(capsuleContent).toContain("## Intent (workflow monthly-sale)");
    expect(capsuleContent).toContain(wfExpected);
    expect(capsuleContent).toContain(
      "Follow this intent. If the task conflicts with it, say so in result.json summary; do not silently pick one.",
    );

    // Verify ordering: Intent comes directly after description and before Role
    const descIdx = capsuleContent.indexOf("Task description line.");
    const intentIdx = capsuleContent.indexOf("## Intent (workflow monthly-sale)");
    const roleIdx = capsuleContent.indexOf("## Role: engineer");
    expect(descIdx).toBeLessThan(intentIdx);
    expect(intentIdx).toBeLessThan(roleIdx);
  });

  test("producer next: missing workflow at claim time throws PLAN_INVALID", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);

    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(
      planPath,
      `id: plan-wf\ntasks:\n  - id: t1\n    role: engineer\n    description: Task description.\n    workflow: monthly-sale\n`,
    );
    await cli(ctx, "plan", "add", planPath);
    await cli(ctx, "approve", "plan-wf");

    // Remove the workflow file behind the scenes before claim
    unlinkSync(join(ctx.root, ".factory/workflows/monthly-sale.md"));

    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(errCode(nextRes)).toBe("PLAN_INVALID");
    expect(nextRes.err).toContain("missing workflow monthly-sale");
  });

  test("tamper detection: editing intent.md causes TAMPER_DETECTED on submit", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);

    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(
      planPath,
      `id: plan-wf\ntasks:\n  - id: t1\n    role: engineer\n    description: Task description.\n    workflow: monthly-sale\n`,
    );
    await cli(ctx, "plan", "add", planPath);
    await cli(ctx, "approve", "plan-wf");

    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    const nextJson = JSON.parse(nextRes.out) as { run_id: string };
    const runId = nextJson.run_id;

    // Tamper with intent.md
    writeFileSync(join(ctx.root, ".factory/runs", runId, "intent.md"), "Tampered intent\n");

    // Write valid result and dummy pr.json (if required)
    const artDir = join(ctx.root, ".factory/artifacts", runId);
    writeFileSync(
      join(artDir, "pr.json"),
      JSON.stringify({ number: 1, branch: "feat-x", head_sha: "a".repeat(40) }),
    );
    writeFileSync(
      join(ctx.root, ".factory/runs", runId, "result.json"),
      JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${runId}/pr.json`] }),
    );

    const submitRes = await cli(ctx, "submit", runId);
    expect(errCode(submitRes)).toBe("TAMPER_DETECTED");
  });

  test("verifier capsule: includes ## Intent before ## rubric.json when intent.md exists", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);

    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(
      planPath,
      `id: plan-wf\ntasks:\n  - id: t1\n    role: engineer\n    description: Task description.\n    workflow: monthly-sale\n`,
    );
    await cli(ctx, "plan", "add", planPath);
    await cli(ctx, "approve", "plan-wf");

    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    const nextJson = JSON.parse(nextRes.out) as { run_id: string };
    const runId = nextJson.run_id;

    // Write valid result and dummy pr.json
    const artDir = join(ctx.root, ".factory/artifacts", runId);
    writeFileSync(
      join(artDir, "pr.json"),
      JSON.stringify({ number: 1, branch: "feat-x", head_sha: "a".repeat(40) }),
    );
    writeFileSync(
      join(ctx.root, ".factory/runs", runId, "result.json"),
      JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${runId}/pr.json`] }),
    );

    const submitRes = await cli(ctx, "submit", runId);
    expect(submitRes.code).toBe(0);

    const verifierRes = await cli(ctx, "next", "--role", "reviewer", "--json");
    expect(verifierRes.code).toBe(0);
    const verifierJson = JSON.parse(verifierRes.out) as { capsule: string };

    const verifierCapsule = readFileSync(join(ctx.root, verifierJson.capsule), "utf8");
    expect(verifierCapsule).toContain("## Intent");
    const wfExpected = readFileSync(join(ctx.root, ".factory/workflows/monthly-sale.md"), "utf8");
    expect(verifierCapsule).toContain(wfExpected);
    expect(verifierCapsule).toContain("Score 0 any criterion whose evidence contradicts this intent.");
    expect(verifierCapsule).not.toContain("progress.md");

    // Ordering: ## Intent comes before ## rubric.json
    const intentIdx = verifierCapsule.indexOf("## Intent");
    const rubricIdx = verifierCapsule.indexOf("## rubric.json");
    expect(intentIdx).toBeLessThan(rubricIdx);
  });
});
