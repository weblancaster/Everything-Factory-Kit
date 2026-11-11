import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseYaml, validateConfig } from "../src/config";
import { compileWorkflows } from "../src/commands/compile-workflows";
import { cli, mkCtx } from "./helpers";

const FIXTURES_DIR = join(import.meta.dir, "fixtures");

describe("compile-workflows", () => {
  test("AC-1: Valid output: compiling a 2-workflow and a 5-workflow (with Role:) fixture each yields YAML that validateConfig accepts", () => {
    const wf2 = join(FIXTURES_DIR, "workflows-2wf.md");
    const yaml2 = compileWorkflows(wf2);
    const parsed2 = parseYaml(yaml2, "draft.yaml");
    const res2 = validateConfig(parsed2);
    expect(res2.problems).toEqual([]);
    expect(res2.config).not.toBeNull();

    const wf5 = join(FIXTURES_DIR, "workflows-5wf.md");
    const yaml5 = compileWorkflows(wf5);
    const parsed5 = parseYaml(yaml5, "draft.yaml");
    const res5 = validateConfig(parsed5);
    expect(res5.problems).toEqual([]);
    expect(res5.config).not.toBeNull();
  });

  test("AC-2: Mapping: role bodies contain each workflow's Steps, Rules and Done when; reviewer body contains Checked by; Never without me produces a HUMAN tier rule for that role", () => {
    const wf = join(FIXTURES_DIR, "workflows-2wf.md");
    const yaml = compileWorkflows(wf);
    const parsed = parseYaml(yaml, "draft.yaml") as any;

    // Check produce roles
    const paymentsRole = parsed.roles.find((r: any) => r.id === "payments");
    expect(paymentsRole).toBeDefined();
    expect(paymentsRole.stage).toBe("PRODUCE");
    expect(paymentsRole.body).toContain("Steps:");
    expect(paymentsRole.body).toContain("1. Verify payment status");
    expect(paymentsRole.body).toContain("2. Process refund in stripe");
    expect(paymentsRole.body).toContain("Rules:");
    expect(paymentsRole.body).toContain("- Never exceed $100 without manager");
    expect(paymentsRole.body).toContain("Exceptions:");
    expect(paymentsRole.body).toContain("- VIP users can receive up to $500");
    expect(paymentsRole.body).toContain("Done when: Refund receipt sent");
    expect(paymentsRole.body).toContain("Read the Intent section in your capsule.");

    // Check reviewer body
    const reviewerRole = parsed.roles.find((r: any) => r.id === "reviewer");
    expect(reviewerRole).toBeDefined();
    expect(reviewerRole.stage).toBe("VERIFY");
    expect(reviewerRole.body).toContain("Checked by: lead");
    expect(reviewerRole.body).toContain("Checked by: manager");
    expect(reviewerRole.body).toContain("Score 0 when the work breaks a Rule or Never without me.");

    // Check tier rules: payments has "Never without me" -> HUMAN tier rule
    expect(parsed.tiers.rules).toContainEqual({
      match: { role: "payments" },
      min_tier: "HUMAN",
    });

    // support-queue has neither Never without me nor Approval points -> not in tier rules
    expect(parsed.tiers.rules.some((r: any) => r.match.role === "support-queue")).toBe(false);
  });

  test("AC-3: Grouping: 5 groups compile with limits.max_producers 5 and pass validateConfig; 13 groups -> WORKFLOWS_NEED_GROUPING listing the groups", () => {
    const wf5 = join(FIXTURES_DIR, "workflows-5wf.md");
    const yaml5 = compileWorkflows(wf5);
    const parsed5 = parseYaml(yaml5, "draft.yaml") as any;
    expect(parsed5.limits).toEqual({ max_producers: 5 });
    const res5 = validateConfig(parsed5);
    expect(res5.problems).toEqual([]);

    // 13 groups
    const lines13: string[] = [];
    for (let i = 1; i <= 13; i++) {
      lines13.push(
        `## Workflow ${i}`,
        `Trigger: trigger ${i}`,
        "Steps:",
        `1. step ${i}`,
        `Checked by: checker`,
        `Done when: done ${i}`,
        `Ships to: dest-${i}`,
        `Source: doc:${i}`,
        "",
      );
    }
    const temp13 = join(tmpdir(), `workflows-13-${Date.now()}.md`);
    writeFileSync(temp13, lines13.join("\n"));
    try {
      expect(() => compileWorkflows(temp13)).toThrow(
        expect.objectContaining({
          code: "WORKFLOWS_NEED_GROUPING",
          message: expect.stringContaining("dest-1"),
        }),
      );
    } finally {
      rmSync(temp13, { force: true });
    }
  });

  test("AC-4: Deterministic and pure: same input gives byte-identical output twice, no .factory/ needed, --out refuses to overwrite", async () => {
    const wf2 = join(FIXTURES_DIR, "workflows-2wf.md");
    const out1 = compileWorkflows(wf2);
    const out2 = compileWorkflows(wf2);
    expect(out1).toBe(out2);

    // No .factory/ needed, works via CLI pure
    const testDir = join(tmpdir(), `efk-pure-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    const outDraft = join(testDir, "draft.yaml");
    try {
      const run1 = await cli(mkCtx({ root: testDir }), "compile-workflows", wf2, "--out", outDraft);
      expect(run1.code).toBe(0);
      expect(existsSync(outDraft)).toBe(true);
      // checks/check-nonempty.ts should also be written
      const checkScript = join(testDir, "checks", "check-nonempty.ts");
      expect(existsSync(checkScript)).toBe(true);
      // ensure no .factory dir was created
      expect(existsSync(join(testDir, ".factory"))).toBe(false);

      // --out refuses to overwrite
      const run2 = await cli(mkCtx({ root: testDir }), "compile-workflows", wf2, "--out", outDraft);
      expect(run2.code).toBe(1);
      expect(run2.err).toContain("USAGE");
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  test("AC-5: PII in workflows.md -> WORKFLOW_PII before any output", () => {
    const tempPii = join(tmpdir(), `workflows-pii-${Date.now()}.md`);
    writeFileSync(
      tempPii,
      [
        "## Leaky workflow",
        "Trigger: trigger",
        "Steps:",
        "1. Send email to founder@example.com",
        "Checked by: checker",
        "Done when: done",
        "Ships to: prod",
        "Source: doc:pii",
      ].join("\n"),
    );
    try {
      expect(() => compileWorkflows(tempPii)).toThrow(
        expect.objectContaining({
          code: "WORKFLOW_PII",
        }),
      );
    } finally {
      rmSync(tempPii, { force: true });
    }
  });

  test("AC-6: START-HERE.md Build step uses compile-workflows and site/start.md is identical; docs/reference.md documents the mapping", () => {
    const startHere = readFileSync(join(import.meta.dir, "..", "START-HERE.md"), "utf8");
    const siteStart = readFileSync(join(import.meta.dir, "..", "site", "start.md"), "utf8");
    expect(startHere).toBe(siteStart);
    expect(startHere).toContain("Run `efk compile-workflows workflows.md --out draft.yaml`");

    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("efk compile-workflows <workflows.md> [--out <draft.yaml>] [--name <factory name>]");
    expect(ref).toContain("PRODUCE roles");
  });

  test("AC-7: Role ids: a Role: of reviewer becomes reviewer-work; two Ships to values that slug to the same id get -2; an empty slug becomes producer-1; a role body over 120 lines gives WORKFLOWS_TOO_LARGE and no output", () => {
    // 1) An empty slug as group 1 becomes producer-1
    // 2) Role: reviewer becomes reviewer-work
    // 3) Duplicate id gets -2
    const tempWf = join(tmpdir(), `workflows-ids-${Date.now()}.md`);
    writeFileSync(
      tempWf,
      [
        "## Workflow Empty Slug",
        "Trigger: trigger",
        "Steps:",
        "1. step",
        "Checked by: checker",
        "Done when: done",
        "Ships to: !!!",
        "Source: doc:1",
        "",
        "## Workflow Reserved",
        "Trigger: trigger",
        "Steps:",
        "1. step",
        "Role: reviewer",
        "Checked by: checker",
        "Done when: done",
        "Ships to: somewhere",
        "Source: doc:2",
        "",
        "## Workflow Dup 1",
        "Trigger: trigger",
        "Steps:",
        "1. step",
        "Checked by: checker",
        "Done when: done",
        "Ships to: web-app",
        "Source: doc:3",
        "",
        "## Workflow Dup 2",
        "Trigger: trigger",
        "Steps:",
        "1. step",
        "Checked by: checker",
        "Done when: done",
        "Ships to: Web App",
        "Source: doc:4",
      ].join("\n"),
    );

    try {
      const yaml = compileWorkflows(tempWf);
      const parsed = parseYaml(yaml, "draft.yaml") as any;
      const roleIds = parsed.roles.map((r: any) => r.id);
      expect(roleIds).toContain("producer-1");
      expect(roleIds).toContain("reviewer-work");
      expect(roleIds).toContain("web-app");
      expect(roleIds).toContain("web-app-2");
    } finally {
      rmSync(tempWf, { force: true });
    }

    // Role body over 120 lines gives WORKFLOWS_TOO_LARGE and no output
    const longSteps = Array.from({ length: 125 }, (_, i) => `${i + 1}. step ${i}`).join("\n");
    const tempLong = join(tmpdir(), `workflows-long-${Date.now()}.md`);
    const tempOut = join(tmpdir(), `draft-should-not-exist-${Date.now()}.yaml`);
    writeFileSync(
      tempLong,
      [
        "## Workflow Huge",
        "Trigger: trigger",
        "Steps:",
        longSteps,
        "Checked by: checker",
        "Done when: done",
        "Ships to: prod",
        "Source: doc:long",
      ].join("\n"),
    );

    try {
      expect(() => compileWorkflows(tempLong, { out: tempOut })).toThrow(
        expect.objectContaining({
          code: "WORKFLOWS_TOO_LARGE",
        }),
      );
      expect(existsSync(tempOut)).toBe(false);
    } finally {
      rmSync(tempLong, { force: true });
      rmSync(tempOut, { force: true });
    }
  });
});
