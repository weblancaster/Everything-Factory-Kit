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

  test("AC-1: v2 fields parse: a workflow with every new single-line field plus Rules and Exceptions bullet lists imports, and the stored .factory/workflows/<id>.md keeps them", async () => {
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
    ].join("\n"));

    const r = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      ok: boolean;
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(r.ok).toBe(true);
    expect(r.imported).toBe(1);
    expect(r.duplicate).toBe(0);
    expect(r.incomplete).toEqual([]);

    const saved = readFileSync(join(ctx.root, ".factory/workflows/complete-workflow.md"), "utf8");
    expect(saved).toContain("Inputs: payload, sig_header");
    expect(saved).toContain("Tools: gh cli, curl");
    expect(saved).toContain("Rules:\n- rule 1\n- rule 2");
    expect(saved).toContain("Exceptions:\n- on error retry");
    expect(saved).toContain("Quality bar: 100% test coverage");
    expect(saved).toContain("Good example: clean payload");
    expect(saved).toContain("Bad example: missing signature");
    expect(saved).toContain("Approval points: lead review");
    expect(saved).toContain("Cadence: continuous");
    expect(saved).toContain("Role: triage-bot");
  });

  test("AC-2: Validation: a bad Inputs name, a bad Role value, and an empty Rules list each fail with WORKFLOW_INVALID", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    // Bad inputs name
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

    // Bad role value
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
    r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("Bad_Role");

    // Empty rules list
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
    r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_INVALID");
    expect(r.err).toContain("Rules");
  });

  test("AC-3: Steps parsing stops at a v2 header (e.g. Steps followed directly by Inputs:) so the header is not taken as a step", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    // Case 1: Steps followed directly by a v2 header (Inputs:) without numbered steps -> fails Steps missing/not numbered
    writeFileSync(wf, [
      "## Steps followed directly by v2 header",
      "Trigger: t",
      "Steps:",
      "Inputs: payload",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    const rInvalid = await cli(ctx, "import-workflows", wf);
    expect(errCode(rInvalid)).toBe("WORKFLOW_INVALID");
    expect(rInvalid.err).toContain("Steps must be a numbered list");

    // Case 2: Numbered steps followed immediately by a v2 header (e.g. Inputs: or Rules:) -> stops and doesn't treat header as step
    writeFileSync(wf, [
      "## Steps followed by v2 fields",
      "Trigger: t",
      "Steps:",
      "1. first real step",
      "2. second real step",
      "Inputs: payload",
      "Rules:",
      "- follow rule",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    const rValid = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      ok: boolean;
      imported: number;
    };
    expect(rValid.ok).toBe(true);
    expect(rValid.imported).toBe(1);
    const saved = readFileSync(join(ctx.root, ".factory/workflows/steps-followed-by-v2-fields.md"), "utf8");
    expect(saved).toContain("1. first real step");
    expect(saved).toContain("Inputs: payload");
  });

  test("AC-4: Completeness: import result contains incomplete[{id, missing}] listing exactly which of the seven fields named in Scope item 2 are absent, and omits workflows that have all seven", async () => {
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
      "Checked by: bot",
      "Done when: 200 OK",
      "Ships to: prod",
      "Source: doc:Webhook",
      "",
      "## Partial workflow",
      "Trigger: cron",
      "Steps:",
      "1. Run cleanup",
      "Tools: cron",
      "Approval points: lead review",
      "Cadence: daily",
      "Role: bot",
      "Checked by: cron-checker",
      "Done when: cleaned",
      "Ships to: db",
      "Source: doc:Cron",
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
    expect(r.imported).toBe(3);
    // Complete workflow has all seven fields -> omitted from incomplete
    // Partial workflow is missing 6 of the 7 (has Tools, plus non-evaluated Approval points/Cadence/Role)
    // Minimal workflow is missing all 7
    expect(r.incomplete).toEqual([
      {
        id: "partial-workflow",
        missing: [
          "Inputs",
          "Rules",
          "Exceptions",
          "Quality bar",
          "Good example",
          "Bad example",
        ],
      },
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
  });

  test("AC-5: Backward compatible: a v1 workflows.md (no v2 fields) imports with the same imported/duplicate counts and file bytes as before", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");
    const v1Content = [
      "## V1 workflow",
      "Trigger: manual",
      "Steps:",
      "1. step one",
      "2. step two",
      "Checked by: reviewer",
      "Done when: merged",
      "Ships to: main",
      "Never without me: prod release",
      "Source: doc:Playbook",
      "",
    ].join("\n");
    writeFileSync(wf, v1Content);

    // First import
    const first = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      ok: boolean;
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(first.ok).toBe(true);
    expect(first.imported).toBe(1);
    expect(first.duplicate).toBe(0);

    const savedBytes = readFileSync(join(ctx.root, ".factory/workflows/v1-workflow.md"), "utf8");
    // Under v1, sectionText was `## ${title}\n${rest.join("\n").trim()}\n`
    const expectedBytes = `## V1 workflow\nTrigger: manual\nSteps:\n1. step one\n2. step two\nChecked by: reviewer\nDone when: merged\nShips to: main\nNever without me: prod release\nSource: doc:Playbook\n`;
    expect(savedBytes).toBe(expectedBytes);

    // Second import (duplicate)
    const second = JSON.parse((await cli(ctx, "import-workflows", wf)).out) as {
      ok: boolean;
      imported: number;
      duplicate: number;
      incomplete: Array<{ id: string; missing: string[] }>;
    };
    expect(second.ok).toBe(true);
    expect(second.imported).toBe(0);
    expect(second.duplicate).toBe(1);

    // File bytes unmodified
    expect(readFileSync(join(ctx.root, ".factory/workflows/v1-workflow.md"), "utf8")).toBe(expectedBytes);
  });

  test("AC-6: PII in a Good example or Bad example line is rejected with WORKFLOW_PII", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    const wf = join(ctx.root, "workflows.md");

    // Good example PII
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
    let r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_PII");
    expect(r.err).toContain("bob@example.com");

    // Bad example PII
    writeFileSync(wf, [
      "## PII in Bad example",
      "Trigger: t",
      "Steps:",
      "1. step",
      "Bad example: call 555-123-4567 directly",
      "Checked by: c",
      "Done when: d",
      "Ships to: s",
      "Source: doc:x",
    ].join("\n"));
    r = await cli(ctx, "import-workflows", wf);
    expect(errCode(r)).toBe("WORKFLOW_PII");
    expect(r.err).toContain("555-123-4567");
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
