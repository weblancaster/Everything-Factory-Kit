import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import { jaccardSimilarity, normalizeStep } from "../src/commands/workflows";

describe("workflow gaps (self-48)", () => {
  test("AC-1: Parse: Observed steps and Observed from import and are stored; PII in an Observed step is rejected with WORKFLOW_PII", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    // Valid workflow with Observed steps and Observed from
    const validWf = join(ctx.root, "workflows.md");
    writeFileSync(validWf, [
      "## Observed workflow",
      "Trigger: weekly email",
      "Steps:",
      "1. Check inbox",
      "2. Respond to urgent messages",
      "Checked by: supervisor",
      "Done when: all replied",
      "Ships to: email",
      "Source: doc:Playbook",
      "Observed steps:",
      "1. Open email client",
      "2. Scan unread messages",
      "3. Draft replies",
      "Observed from: email:\"support weekly\", doc:TriageGuide",
    ].join("\n"));

    const res = await cli(ctx, "import-workflows", validWf);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out) as { ok: boolean; imported: number };
    expect(parsed.ok).toBe(true);
    expect(parsed.imported).toBe(1);

    const storedPath = join(ctx.root, ".factory/workflows/observed-workflow.md");
    expect(existsSync(storedPath)).toBe(true);
    const storedContent = readFileSync(storedPath, "utf8");
    expect(storedContent).toContain("Observed steps:");
    expect(storedContent).toContain("1. Open email client");
    expect(storedContent).toContain("2. Scan unread messages");
    expect(storedContent).toContain("3. Draft replies");
    expect(storedContent).toContain("Observed from: email:\"support weekly\", doc:TriageGuide");

    // PII in an Observed step is rejected with WORKFLOW_PII
    const piiWf = join(ctx.root, "pii-workflows.md");
    writeFileSync(piiWf, [
      "## PII workflow",
      "Trigger: ticket",
      "Steps:",
      "1. Review ticket",
      "Checked by: lead",
      "Done when: closed",
      "Ships to: tracker",
      "Source: doc:Guide",
      "Observed steps:",
      "1. Contact user at support-lead@company.com for details",
      "Observed from: doc:Guide",
    ].join("\n"));

    const piiRes = await cli(ctx, "import-workflows", piiWf);
    expect(errCode(piiRes)).toBe("WORKFLOW_PII");
    expect(piiRes.err).toContain("support-lead@company.com");
  });

  test("AC-2: Gaps: a fixture with one renamed-but-similar step, one extra observed step and one missing stated step yields exactly that only_stated/only_observed result", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    // Stated steps:
    // 1. generate customer monthly invoices report (will match observed step with Jaccard >= 0.6)
    // 2. notify billing department via email (missing in observed -> only_stated)
    //
    // Observed steps:
    // 1. generate monthly customer invoices report (renamed / similar words -> Jaccard >= 0.6)
    // 2. archive generated invoices to cold storage (extra observed -> only_observed)
    //
    // Check Jaccard similarity:
    // s1 words: "generate", "customer", "monthly", "invoices", "report" (5 words)
    // o1 words: "generate", "monthly", "customer", "invoices", "report" (5 words)
    // If identical word sets, Jaccard is 1.0 >= 0.6.
    // Let's make it renamed-but-similar:
    // s1: "generate customer monthly invoices report export" (words: generate, customer, monthly, invoices, report, export -> 6 words)
    // o1: "generate customer monthly invoices report files" (words: generate, customer, monthly, invoices, report, files -> 6 words)
    // intersection: 5 (generate, customer, monthly, invoices, report)
    // union: 7 (generate, customer, monthly, invoices, report, export, files)
    // similarity = 5 / 7 = 0.714 >= 0.6!
    const s1Words = normalizeStep("generate customer monthly invoices report export");
    const o1Words = normalizeStep("generate customer monthly invoices report files");
    expect(jaccardSimilarity(s1Words, o1Words)).toBeGreaterThanOrEqual(0.6);

    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, [
      "## Invoicing",
      "Trigger: end of month",
      "Steps:",
      "1. generate customer monthly invoices report export",
      "2. notify billing department via email",
      "Checked by: accounting",
      "Done when: sent",
      "Ships to: billing",
      "Source: doc:Finance",
      "Observed steps:",
      "1. generate customer monthly invoices report files",
      "2. archive generated invoices to cold storage",
      "Observed from: doc:PastRuns",
    ].join("\n"));

    await cli(ctx, "import-workflows", wf);

    const res = await cli(ctx, "workflows", "gaps", "invoicing", "--json");
    expect(res.code).toBe(0);
    const gaps = JSON.parse(res.out) as {
      id: string;
      only_stated: string[];
      only_observed: string[];
      order_differs: boolean;
    };

    expect(gaps.id).toBe("invoicing");
    expect(gaps.only_stated).toEqual(["notify billing department via email"]);
    expect(gaps.only_observed).toEqual(["archive generated invoices to cold storage"]);
    expect(gaps.order_differs).toBe(false);
  });

  test("AC-3: Order: the same steps in a different order give order_differs true with empty only_stated and only_observed; identical lists give empty gaps and order_differs false", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, [
      "## Reordered steps",
      "Trigger: trigger",
      "Steps:",
      "1. validate incoming data payload",
      "2. write record to database table",
      "Checked by: checker",
      "Done when: done",
      "Ships to: db",
      "Source: doc:Manual",
      "Observed steps:",
      "1. write record to database table",
      "2. validate incoming data payload",
      "Observed from: doc:Manual",
      "",
      "## Identical steps",
      "Trigger: trigger",
      "Steps:",
      "1. validate incoming data payload",
      "2. write record to database table",
      "Checked by: checker",
      "Done when: done",
      "Ships to: db",
      "Source: doc:Manual",
      "Observed steps:",
      "1. validate incoming data payload",
      "2. write record to database table",
      "Observed from: doc:Manual",
    ].join("\n"));

    await cli(ctx, "import-workflows", wf);

    // Test reordered
    const reorderedRes = await cli(ctx, "workflows", "gaps", "reordered-steps", "--json");
    expect(reorderedRes.code).toBe(0);
    const reordered = JSON.parse(reorderedRes.out) as {
      id: string;
      only_stated: string[];
      only_observed: string[];
      order_differs: boolean;
    };
    expect(reordered.id).toBe("reordered-steps");
    expect(reordered.only_stated).toEqual([]);
    expect(reordered.only_observed).toEqual([]);
    expect(reordered.order_differs).toBe(true);

    // Test identical
    const identicalRes = await cli(ctx, "workflows", "gaps", "identical-steps", "--json");
    expect(identicalRes.code).toBe(0);
    const identical = JSON.parse(identicalRes.out) as {
      id: string;
      only_stated: string[];
      only_observed: string[];
      order_differs: boolean;
    };
    expect(identical.id).toBe("identical-steps");
    expect(identical.only_stated).toEqual([]);
    expect(identical.only_observed).toEqual([]);
    expect(identical.order_differs).toBe(false);
  });

  test("AC-4: Read-only: workflows gaps appends no events and writes no files", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));

    const wf = join(ctx.root, "workflows.md");
    writeFileSync(wf, [
      "## Test gaps",
      "Trigger: trigger",
      "Steps:",
      "1. step one",
      "Checked by: checker",
      "Done when: done",
      "Ships to: tracker",
      "Source: doc:Manual",
      "Observed steps:",
      "1. step one",
      "Observed from: doc:Manual",
      "",
      "## Unobserved",
      "Trigger: trigger",
      "Steps:",
      "1. step one",
      "Checked by: checker",
      "Done when: done",
      "Ships to: tracker",
      "Source: doc:Manual",
    ].join("\n"));

    await cli(ctx, "import-workflows", wf);

    // Snapshot event count and files in .factory
    const initialEvents = readEvents(ctx);
    const factoryDir = join(ctx.root, ".factory");

    function getFileTree(dir: string): Record<string, { size: number; mtime: number }> {
      const tree: Record<string, { size: number; mtime: number }> = {};
      function walk(d: string, prefix: string) {
        for (const entry of readdirSync(d)) {
          const full = join(d, entry);
          const rel = prefix ? `${prefix}/${entry}` : entry;
          const stat = statSync(full);
          if (stat.isDirectory()) {
            walk(full, rel);
          } else {
            tree[rel] = { size: stat.size, mtime: stat.mtimeMs };
          }
        }
      }
      walk(dir, "");
      return tree;
    }

    const beforeTree = getFileTree(factoryDir);

    // Run gaps command in both JSON and text mode, all and specific ID
    const r1 = await cli(ctx, "workflows", "gaps", "--json");
    expect(r1.code).toBe(0);
    const r2 = await cli(ctx, "workflows", "gaps", "test-gaps", "--json");
    expect(r2.code).toBe(0);
    const r3 = await cli(ctx, "workflows", "gaps");
    expect(r3.code).toBe(0);

    const afterEvents = readEvents(ctx);
    expect(afterEvents.length).toBe(initialEvents.length);
    expect(afterEvents).toEqual(initialEvents);

    const afterTree = getFileTree(factoryDir);
    expect(afterTree).toEqual(beforeTree);
  });
});
