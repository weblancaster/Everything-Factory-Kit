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
});
