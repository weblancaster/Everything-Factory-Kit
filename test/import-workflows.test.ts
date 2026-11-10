import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { readEvents } from "../src/events";

describe("import-workflows", () => {
  test("AC-1: requires initialized factory", async () => {
    const ctx = mkCtx();
    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, "## A\nTrigger: t\nSteps:\n1. x\nChecked by: c\nDone when: d\nShips to: s\nSource: doc:x\n");
    const r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("NOT_INITIALIZED");
  });

  test("AC-2: valid file imports and emits workflow_imported events", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, [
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
      "## Support triage",
      "Trigger: New ticket",
      "Steps:",
      "1. Classify",
      "2. Reply",
      "Checked by: QA",
      "Done when: customer confirms",
      "Ships to: helpdesk",
      "Never without me: refunds over $500",
      "Source: email:\"refund pattern\"",
      "",
    ].join("\n"));
    const r = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as { imported: number };
    expect(r.imported).toBe(2);
    expect(existsSync(join(ctx.root, ".factory/workflows/monthly-sale.md"))).toBe(true);
    expect(existsSync(join(ctx.root, ".factory/workflows/support-triage.md"))).toBe(true);
    const ev = readEvents(ctx).filter((e) => e.event === "workflow_imported");
    expect(ev).toHaveLength(2);
    expect(ev[0]?.workflow_source).toContain("doc:");
    expect(ev[1]?.workflow_source).toContain("email:");
  });

  test("AC-3: missing numbered steps -> WORKFLOW_INVALID", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, "## A\nTrigger: t\nSteps:\nChecked by: c\nDone when: d\nShips to: s\nSource: doc:x\n");
    const r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
  });

  test("AC-4: PII -> WORKFLOW_PII with line and match", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, "## A\nTrigger: t\nSteps:\n1. email alice@example.com\nChecked by: c\nDone when: d\nShips to: s\nSource: doc:x\n");
    const r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_PII");
    expect(r.err).toContain("line 4");
    expect(r.err).toContain("alice@example.com");
  });

  test("AC-5: identical re-import is no-op; changed content emits new event", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    const body = "## A\nTrigger: t\nSteps:\n1. do x\nChecked by: c\nDone when: d\nShips to: s\nSource: doc:x\n";
    writeFileSync(wf, body);
    await cli(ctx, "import-workflows", wf);
    const first = readEvents(ctx).filter((e) => e.event === "workflow_imported").length;
    const noOp = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as { duplicate: number; imported: number };
    expect(noOp.duplicate).toBe(1);
    expect(noOp.imported).toBe(0);

    writeFileSync(wf, body.replace("do x", "do y"));
    await cli(ctx, "import-workflows", wf);
    const second = readEvents(ctx).filter((e) => e.event === "workflow_imported").length;
    expect(second).toBe(first + 1);
    expect(readFileSync(join(ctx.root, ".factory/workflows/a.md"), "utf8")).toContain("do y");
  });

  test("v2: parses optional fields and reports incomplete", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, [
      "## Complete workflow",
      "Trigger: webhook",
      "Steps:",
      "1. Parse body",
      "2. Respond",
      "Inputs: payload, sig_header",
      "Tools: gh cli, curl",
      "Rules:",
      "- rule 1",
      "- rule 2",
      "Exceptions:",
      "- on error retry",
      "Quality bar: 100% test coverage",
      "Good example: clean payload",
      "Bad example: missing signature",
      "Approval points: lead review",
      "Cadence: continuous",
      "Role: triage-bot",
      "Checked by: bot",
      "Done when: 200 OK",
      "Ships to: prod",
      "Source: doc:Webhook",
      "",
      "## Minimal workflow",
      "Trigger: cron",
      "Steps:",
      "1. Run cleanup",
      "Checked by: cron-checker",
      "Done when: cleaned",
      "Ships to: db",
      "Source: doc:Cron",
      "",
    ].join("\n"));

    const r = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      ok: boolean;
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(r.ok).toBe(true);
    expect(r.imported).toBe(2);
    expect(r.duplicate).toBe(0);
    // Complete workflow has all 7 v2 fields present, so it shouldn't be in incomplete
    // Minimal workflow is missing all 7 v2 fields
    expect(r.incomplete).toEqual([
      {
        id: "minimal-workflow",
        missing: [
          "Inputs",
          "Tools",
          "Rules",
          "Exceptions",
          "Quality bar",
          "Good example",
          "Bad example",
        ],
      },
    ]);

    // Check saved workflow file content includes the v2 fields
    const savedComplete = readFileSync(join(ctx.root, ".factory/workflows/complete-workflow.md"), "utf8");
    expect(savedComplete).toContain("Inputs: payload, sig_header");
    expect(savedComplete).toContain("Rules:\n- rule 1\n- rule 2");
  });

  test("v2: inputs validation", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    // Invalid input identifier (uppercase or starts with number or invalid chars)
    writeFileSync(wf, [
      "## Bad inputs",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Inputs: valid_one, BadName",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    let r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("BadName");

    // Trailing comma / empty item
    writeFileSync(wf, [
      "## Empty input item",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Inputs: valid_one, ",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
  });

  test("v2: role validation", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    writeFileSync(wf, [
      "## Bad role",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Role: Bad_Role",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    const r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("Bad_Role");
  });

  test("v2: list field without bullets -> WORKFLOW_INVALID", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    writeFileSync(wf, [
      "## Empty rules",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Rules:",
      "Quality bar: high",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    let r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("Rules");

    writeFileSync(wf, [
      "## Empty exceptions",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Exceptions:",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("Exceptions");
  });

  test("v2: PII in example lines is caught", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    writeFileSync(wf, [
      "## PII in Good example",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Good example: contact bob@example.com for help",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    const r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_PII");
    expect(r.err).toContain("bob@example.com");
  });

  test("v2: duplicate workflow still reports incomplete correctly", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    const content = [
      "## Partial workflow",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Tools: bash",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n");
    writeFileSync(wf, content);

    const first = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(first.imported).toBe(1);
    expect(first.duplicate).toBe(0);
    expect(first.incomplete).toHaveLength(1);
    expect(first.incomplete[0]?.missing).not.toContain("Tools");
    expect(first.incomplete[0]?.missing).toContain("Inputs");

    const second = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(second.imported).toBe(0);
    expect(second.duplicate).toBe(1);
    expect(second.incomplete).toEqual(first.incomplete);
  });
});
