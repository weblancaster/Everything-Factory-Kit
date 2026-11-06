import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function runCheck(checkPath: string, env: Record<string, string>): number {
  try {
    execSync(`bun ${join(ROOT, checkPath)}`, {
      env: { ...process.env, ...env },
      stdio: "pipe",
    });
    return 0;
  } catch (err: any) {
    return err.status ?? 1;
  }
}

describe("probing checks with hand-made bad artifacts beyond shipped fixtures", () => {
  test("software: probe 1 (failed > 0) and probe 2 (passed == 0) and probe 3 (diff touches .env)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-sw-"));
    try {
      // Shipped fail is passed=0, failed=1. Probe 1: passed=5, failed=1.
      writeFileSync(join(tmp, "test-report.json"), JSON.stringify({ passed: 5, failed: 1 }));
      writeFileSync(join(tmp, "patch.diff"), "--- a/foo\n+++ b/foo\n");
      expect(runCheck("examples/software/checks/tests-pass.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Probe 2: passed=0, failed=0 (no tests run)
      writeFileSync(join(tmp, "test-report.json"), JSON.stringify({ passed: 0, failed: 0 }));
      writeFileSync(join(tmp, "patch.diff"), "--- a/foo\n+++ b/foo\n");
      expect(runCheck("examples/software/checks/tests-pass.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Probe 3: passed=2, failed=0, but patch touches .env.local
      writeFileSync(join(tmp, "test-report.json"), JSON.stringify({ passed: 2, failed: 0 }));
      writeFileSync(join(tmp, "patch.diff"), "--- a/.env.local\n+++ b/.env.local\n+SECRET=1\n");
      expect(runCheck("examples/software/checks/tests-pass.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Sanity clean pass
      writeFileSync(join(tmp, "patch.diff"), "--- a/foo\n+++ b/foo\n");
      expect(runCheck("examples/software/checks/tests-pass.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("content-marketing: probe word count < 300, word count > 1500, unresolved [cite], banned phrase", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-cm-"));
    try {
      const goodSources = [{ n: 1, url: "https://example.com/source" }];
      writeFileSync(join(tmp, "sources.json"), JSON.stringify(goodSources));

      // Under 300 words
      const shortPost = "Word ".repeat(250) + " [1]";
      writeFileSync(join(tmp, "post.md"), shortPost);
      expect(runCheck("examples/content-marketing/checks/post-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Over 1500 words
      const longPost = "Word ".repeat(1501) + " [1]";
      writeFileSync(join(tmp, "post.md"), longPost);
      expect(runCheck("examples/content-marketing/checks/post-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Unresolved citation [2]
      const unresPost = "Word ".repeat(350) + " [2]";
      writeFileSync(join(tmp, "post.md"), unresPost);
      expect(runCheck("examples/content-marketing/checks/post-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Banned phrase "guaranteed results"
      const bannedPost = "Word ".repeat(350) + " guaranteed results [1]";
      writeFileSync(join(tmp, "post.md"), bannedPost);
      expect(runCheck("examples/content-marketing/checks/post-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Good post passes
      const goodPost = "Word ".repeat(350) + " [1]";
      writeFileSync(join(tmp, "post.md"), goodPost);
      expect(runCheck("examples/content-marketing/checks/post-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("customer-support: probe over 200 words, missing customer name, non-approved $, foreign email", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-cs-"));
    try {
      // Over 200 words
      writeFileSync(join(tmp, "ticket.json"), JSON.stringify({ customer_name: "Alice", refund_approved: true }));
      writeFileSync(join(tmp, "reply.md"), "Hi Alice, " + "word ".repeat(205) + " refund $50 support@acme.com");
      expect(runCheck("examples/customer-support/checks/reply-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Missing customer name
      writeFileSync(join(tmp, "reply.md"), "Hi Bob, your refund of $50 is approved. support@acme.com");
      expect(runCheck("examples/customer-support/checks/reply-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Mentioning dollar amount when refund_approved is false
      writeFileSync(join(tmp, "ticket.json"), JSON.stringify({ customer_name: "Alice", refund_approved: false }));
      writeFileSync(join(tmp, "reply.md"), "Hi Alice, we cannot offer $50 refund. support@acme.com");
      expect(runCheck("examples/customer-support/checks/reply-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Foreign email other than support@
      writeFileSync(join(tmp, "ticket.json"), JSON.stringify({ customer_name: "Alice", refund_approved: true }));
      writeFileSync(join(tmp, "reply.md"), "Hi Alice, here is $50 refund. Contact sales@acme.com or support@acme.com");
      expect(runCheck("examples/customer-support/checks/reply-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Good approved refund
      writeFileSync(join(tmp, "reply.md"), "Hi Alice, here is $50 refund. Contact support@acme.com");
      expect(runCheck("examples/customer-support/checks/reply-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("sales-outreach: probe over 120 words, missing unsubscribe, missing company name, unresolved mustache {{", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-so-"));
    try {
      writeFileSync(join(tmp, "prospect.json"), JSON.stringify({ company: "AcmeCorp" }));

      // Over 120 words
      writeFileSync(join(tmp, "email.md"), "Hi AcmeCorp, " + "word ".repeat(125) + " Unsubscribe here.");
      expect(runCheck("examples/sales-outreach/checks/email-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Missing unsubscribe
      writeFileSync(join(tmp, "email.md"), "Hi AcmeCorp, would you like to buy our software?");
      expect(runCheck("examples/sales-outreach/checks/email-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Missing company name
      writeFileSync(join(tmp, "email.md"), "Hi friend, would you like to buy our software? Unsubscribe here.");
      expect(runCheck("examples/sales-outreach/checks/email-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Unresolved template token {{title}}
      writeFileSync(join(tmp, "email.md"), "Hi AcmeCorp {{title}}, would you like to buy? Unsubscribe here.");
      expect(runCheck("examples/sales-outreach/checks/email-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Clean pass
      writeFileSync(join(tmp, "email.md"), "Hi AcmeCorp team, great product! Unsubscribe here.");
      expect(runCheck("examples/sales-outreach/checks/email-rules.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("research-report: probe missing claim quote in report, missing claim source_url, missing ## Sources", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-rr-"));
    try {
      // Quote not in report
      writeFileSync(join(tmp, "claims.json"), JSON.stringify([{ claim: "Market grew", source_url: "https://stat.org", quote: "market grew by 50%" }]));
      writeFileSync(join(tmp, "report.md"), "## Summary\nMarket grew by 20%.\n## Sources\nhttps://stat.org");
      expect(runCheck("examples/research-report/checks/claims-grounded.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Missing source_url
      writeFileSync(join(tmp, "claims.json"), JSON.stringify([{ claim: "Market grew", quote: "market grew by 50%" }]));
      writeFileSync(join(tmp, "report.md"), "## Summary\nAs noted, market grew by 50%.\n## Sources\nnone");
      expect(runCheck("examples/research-report/checks/claims-grounded.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Missing ## Sources heading
      writeFileSync(join(tmp, "claims.json"), JSON.stringify([{ claim: "Market grew", source_url: "https://stat.org", quote: "market grew by 50%" }]));
      writeFileSync(join(tmp, "report.md"), "## Summary\nAs noted, market grew by 50%.\nReferences: https://stat.org");
      expect(runCheck("examples/research-report/checks/claims-grounded.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Clean pass
      writeFileSync(join(tmp, "report.md"), "## Summary\nAs noted, market grew by 50%.\n## Sources\nhttps://stat.org");
      expect(runCheck("examples/research-report/checks/claims-grounded.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("data-analytics: probe header mismatch, empty cell in CSV, key number not in CSV, missing ## Key numbers", () => {
    const tmp = mkdtempSync(join(tmpdir(), "probe-da-"));
    try {
      writeFileSync(join(tmp, "expected_columns.json"), JSON.stringify(["date", "users", "churn"]));

      // Header mismatch
      writeFileSync(join(tmp, "metrics.csv"), "date,users,revenue\n2026-11-01,100,500");
      writeFileSync(join(tmp, "report.md"), "## Key numbers\nWe had 100 users.\n## Notes");
      expect(runCheck("examples/data-analytics/checks/metrics-valid.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Empty cell
      writeFileSync(join(tmp, "metrics.csv"), "date,users,churn\n2026-11-01,100,");
      expect(runCheck("examples/data-analytics/checks/metrics-valid.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Key number (999) not in CSV
      writeFileSync(join(tmp, "metrics.csv"), "date,users,churn\n2026-11-01,100,5");
      writeFileSync(join(tmp, "report.md"), "## Key numbers\nTotal users was 999.\n## Notes");
      expect(runCheck("examples/data-analytics/checks/metrics-valid.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(1);

      // Clean pass
      writeFileSync(join(tmp, "report.md"), "## Key numbers\nTotal users was 100, churn was 5.\n## Notes");
      expect(runCheck("examples/data-analytics/checks/metrics-valid.ts", { EFK_ARTIFACTS_DIR: tmp })).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
