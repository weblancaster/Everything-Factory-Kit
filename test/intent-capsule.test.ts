import { describe, expect, test, beforeEach, afterEach } from "bun:test";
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

beforeEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

afterEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

describe("self-46: workflow intent in capsules", () => {
  test("AC-1: plan parsing and plan add: accepts valid workflow, rejects invalid workflow id, rejects unknown workflow file, and leaves plans without workflow unchanged", async () => {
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

    // Plans without workflow parse identically and unchanged
    const noWfYaml = `
id: plan-no-wf
tasks:
  - id: t1
    role: engineer
    description: Do task 1
`;
    const noWfPlan = parsePlan(noWfYaml, cfg);
    expect(noWfPlan.tasks[0]?.workflow).toBeUndefined();
    expect(noWfPlan.tasks[0]?.id).toBe("t1");
    expect(noWfPlan.tasks[0]?.role).toBe("engineer");
    expect(noWfPlan.tasks[0]?.description).toBe("Do task 1");

    // Invalid workflow id regex rejected at parsePlan
    const invalidYaml = `
id: plan-wf-bad
tasks:
  - id: t1
    role: engineer
    description: Do task 1
    workflow: Monthly_Sale!
`;
    expect(() => parsePlan(invalidYaml, cfg)).toThrow("invalid workflow name");

    // Invalid workflow id rejected at efk plan add
    const planBadPath = join(ctx.root, "plan-bad.yaml");
    writeFileSync(planBadPath, invalidYaml);
    const rBad = await cli(ctx, "plan", "add", planBadPath);
    expect(errCode(rBad)).toBe("PLAN_INVALID");
    expect(rBad.err).toContain("invalid workflow name");

    // Unknown workflow file rejected at efk plan add with remediation
    const planUnknownPath = join(ctx.root, "plan-unknown.yaml");
    writeFileSync(
      planUnknownPath,
      `id: plan-wf-unknown\ntasks:\n  - id: t1\n    role: engineer\n    description: Test task\n    workflow: monthly-sale\n`,
    );
    const rUnknown = await cli(ctx, "plan", "add", planUnknownPath);
    expect(errCode(rUnknown)).toBe("PLAN_INVALID");
    expect(rUnknown.err).toContain("task t1: unknown workflow monthly-sale");
    expect(rUnknown.err).toContain("Run `efk import-workflows` first.");

    // Plan without workflow succeeds at efk plan add
    const planNoWfPath = join(ctx.root, "plan-no-wf.yaml");
    writeFileSync(planNoWfPath, noWfYaml);
    const rNoWf = await cli(ctx, "plan", "add", planNoWfPath);
    expect(rNoWf.code).toBe(0);
  });

  test("AC-2: producer capsule: claiming a task with workflow: writes runs/<run>/intent.md equal to the workflow file and the capsule contains the Intent section after the description", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);
    await cli(ctx, "workflows", "approve", "monthly-sale");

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

  test("AC-5: missing workflow file at claim time -> PLAN_INVALID and no claimed event", async () => {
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

    // Assert that no claimed event was emitted in events.jsonl
    const eventsPath = join(ctx.root, ".factory/events.jsonl");
    const eventsContent = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
    const events = eventsContent
      .trim()
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { event: string });
    expect(events.some((e) => e.event === "claimed")).toBe(false);
  });

  test("AC-3: tamper: editing runs/<run>/intent.md after claim makes submit fail with TAMPER_DETECTED", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);
    await cli(ctx, "workflows", "approve", "monthly-sale");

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

  test("AC-4: verifier capsule contains the Intent section when intent.md exists and never contains progress.md text", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wfPath = join(ctx.root, "workflows.md");
    writeFileSync(wfPath, sampleWorkflow);
    await cli(ctx, "import-workflows", wfPath);
    await cli(ctx, "workflows", "approve", "monthly-sale");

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
