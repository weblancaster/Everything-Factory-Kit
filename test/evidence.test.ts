import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cli, mkCtx } from "./helpers";
import { next, sanitizeEvidence, submit } from "../src/commands/work";
import { fpath } from "../src/ctx";
import { replay } from "../src/replay";
import { readEvents } from "../src/events";

const WORKER_ENV = ["EFK_RUN_ID", "EFK_RUN_DIR", "EFK_SESSION", "EFK_HARNESS", "EFK_ACTOR", "EFK_CAPSULE_PATH"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const v of WORKER_ENV) {
    savedEnv[v] = process.env[v];
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of WORKER_ENV) {
    if (savedEnv[v] === undefined) delete process.env[v];
    else process.env[v] = savedEnv[v];
  }
});

function makeFactory(root: string, rubric: Array<{ id: string; criterion: string }> = []) {
  const draft = {
    name: "evidence-factory",
    approval: "chat",
    roles: [
      { id: "planner", stage: "PLAN" },
      { id: "engineer", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ],
    checks: [{ id: "ok", kind: "script", command: "true", timeout_sec: 5 }],
    adapters: {},
    tiers: { rules: [] },
    release: { command: "true" },
  };
  writeFileSync(join(root, "draft.yaml"), Bun.YAML.stringify(draft));

  const plan = {
    id: "p1",
    tier: "AUTO",
    tasks: [
      {
        id: "task1",
        role: "engineer",
        description: "Build task 1 description",
        checks: ["ok"],
        rubric,
      },
    ],
  };
  writeFileSync(join(root, "plan.yaml"), Bun.YAML.stringify(plan));
}

async function approvePlan(ctx: ReturnType<typeof mkCtx>) {
  const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as {
    items: { kind: string; id: string; confirm: string }[];
  };
  const item = pending.items.find((i) => i.kind === "plan" && i.id === "p1");
  if (!item) throw new Error("plan p1 not found in pending");
  const res = await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", item.confirm);
  expect(res.code).toBe(0);
}

describe("evidence sanitization (self-67)", () => {
  test("AC-1: sanitizeEvidence drops an unknown id, a non-string value and an empty value with one warning each, cuts a 302-character value to 300 characters ending in '...', and returns {} with a warning for a non-object", () => {
    const rubricIds = ["AC-1", "AC-2", "AC-3", "AC-4", "AC-5"];

    // Non-object cases
    const nonObj1 = sanitizeEvidence(null, rubricIds);
    expect(nonObj1.evidence).toEqual({});
    expect(nonObj1.warnings.length).toBe(1);
    expect(nonObj1.warnings[0]).toContain("not an object");

    const nonObj2 = sanitizeEvidence("just a string", rubricIds);
    expect(nonObj2.evidence).toEqual({});
    expect(nonObj2.warnings.length).toBe(1);

    const nonObj3 = sanitizeEvidence(["array"], rubricIds);
    expect(nonObj3.evidence).toEqual({});
    expect(nonObj3.warnings.length).toBe(1);

    // Object with: unknown id, non-string value, empty value, 302-character value, and valid value
    const long302 = "a".repeat(302);
    const raw = {
      "UNKNOWN-ID": "valid citation",
      "AC-1": 12345, // non-string value
      "AC-2": "", // empty value
      "AC-3": long302, // 302 characters
      "AC-4": "test/evidence.test.ts:42", // valid normal
    };

    const result = sanitizeEvidence(raw, rubricIds);

    // Unknown id dropped
    expect(result.evidence["UNKNOWN-ID"]).toBeUndefined();
    // Non-string dropped
    expect(result.evidence["AC-1"]).toBeUndefined();
    // Empty dropped
    expect(result.evidence["AC-2"]).toBeUndefined();
    // 302 chars cut to 300 ending with "..."
    expect(result.evidence["AC-3"]).toBeDefined();
    expect(result.evidence["AC-3"]?.length).toBe(300);
    expect(result.evidence["AC-3"]).toBe("a".repeat(297) + "...");
    // Valid preserved
    expect(result.evidence["AC-4"]).toBe("test/evidence.test.ts:42");

    // Warnings: one for unknown id, one for non-string, one for empty, one for truncation
    expect(result.warnings.length).toBe(4);
    expect(result.warnings.some((w) => w.includes("UNKNOWN-ID"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("AC-1"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("AC-2"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("AC-3"))).toBe(true);
  });

  test("AC-2: submit with a 302-character evidence value and an unknown id succeeds (submitted event, no RESULT_INVALID) and writes evidence-warnings.json listing both", async () => {
    const root = join(tmpdir(), `efk-test-ac2-submit-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "AC-1", criterion: "criterion 1" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const runId = String(claim.run_id);
      const resultPath = fpath(ctx, "runs", runId, "result.json");

      const long302 = "b".repeat(302);
      writeFileSync(
        resultPath,
        JSON.stringify({
          summary: "submit with overlong evidence and unknown id",
          artifacts: [],
          evidence: {
            "AC-1": long302,
            "AC-UNKNOWN": "test/unknown.ts:1",
          },
        }),
      );

      // submit does NOT throw RESULT_INVALID
      expect(() => submit(ctx, runId)).not.toThrow();

      // Check evidence-warnings.json was written and lists both
      const warningsPath = fpath(ctx, "runs", runId, "evidence-warnings.json");
      expect(existsSync(warningsPath)).toBe(true);
      const content = JSON.parse(readFileSync(warningsPath, "utf8")) as { warnings: string[] };
      expect(content.warnings.some((w) => w.includes("AC-1"))).toBe(true);
      expect(content.warnings.some((w) => w.includes("AC-UNKNOWN"))).toBe(true);

      // Verify board status is submitted
      const board = replay(readEvents(ctx));
      expect(board.tasks["p1.task1"]?.status).toBe("submitted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-3: submit with a missing summary or a missing listed artifact still fails with RESULT_INVALID", async () => {
    const root = join(tmpdir(), `efk-test-ac3-fail-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "AC-1", criterion: "criterion 1" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      // Subcase 1: Missing summary fails with RESULT_INVALID
      const claim1 = next(ctx, "engineer");
      const runId1 = String(claim1.run_id);
      const resultPath1 = fpath(ctx, "runs", runId1, "result.json");

      writeFileSync(
        resultPath1,
        JSON.stringify({
          artifacts: [],
        }),
      );
      expect(() => submit(ctx, runId1)).toThrow("result.json must be {\"summary\": string, \"artifacts\": string[]}");
      expect(replay(readEvents(ctx)).tasks["p1.task1"]?.last_error).toBe("RESULT_INVALID");

      // Subcase 2: Missing listed artifact fails with RESULT_INVALID
      // Task was requeued to attempt 2 after RESULT_INVALID on attempt 1
      const claim2 = next(ctx, "engineer");
      const runId2 = String(claim2.run_id);
      const resultPath2 = fpath(ctx, "runs", runId2, "result.json");

      writeFileSync(
        resultPath2,
        JSON.stringify({
          summary: "missing artifact test",
          artifacts: ["non-existent-artifact.txt"],
          responses: [{ id: "ERR:RESULT_INVALID", action: "FIX", note: "fixed result.json shape" }],
        }),
      );
      expect(() => submit(ctx, runId2)).toThrow("lists a missing artifact: non-existent-artifact.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-4: The verifier capsule shows only sanitized evidence (no unknown id, no value over 300 characters)", async () => {
    const root = join(tmpdir(), `efk-test-ac4-capsule-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "AC-VALID", criterion: "valid criterion" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const runId = String(claim.run_id);
      const resultPath = fpath(ctx, "runs", runId, "result.json");

      const long302 = "c".repeat(302);
      writeFileSync(
        resultPath,
        JSON.stringify({
          summary: "ready for review",
          artifacts: [],
          evidence: {
            "AC-VALID": long302,
            "AC-UNKNOWN": "should not appear in verifier capsule",
          },
        }),
      );
      submit(ctx, runId);

      // Verifier claims task
      const verifierClaim = next(ctx, "reviewer");
      expect(verifierClaim.task).toBe("p1.task1");
      const verifierCapsulePath = fpath(ctx, "runs", runId, "verifier-capsule.md");
      const verifierCapsuleText = readFileSync(verifierCapsulePath, "utf8");

      // Extract the Producer-claimed evidence section
      const evidenceSection = verifierCapsuleText.split("## rubric.json")[0];
      expect(evidenceSection).toContain("## Producer-claimed evidence (verify each claim; do not trust it)");
      // AC-VALID should appear, cut to 300 chars ending in "..."
      expect(evidenceSection).toContain("- AC-VALID: " + "c".repeat(297) + "...");
      expect(evidenceSection).not.toContain("c".repeat(302));
      // AC-UNKNOWN must NOT appear in evidence section
      expect(evidenceSection).not.toContain("AC-UNKNOWN");
      expect(evidenceSection).not.toContain("should not appear in verifier capsule");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-5: The producer capsule states the 300-character evidence limit", async () => {
    const root = join(tmpdir(), `efk-test-ac5-capsule-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "AC-1", criterion: "criterion 1" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const capsulePath = join(root, String(claim.capsule));
      const capsuleText = readFileSync(capsulePath, "utf8");

      expect(capsuleText).toContain("Each evidence value is at most 300 characters (one test name or file:line); longer values are cut.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-6: docs/reference.md documents advisory evidence, the limit and evidence-warnings.json; shown by file:line", () => {
    const referenceMd = readFileSync("docs/reference.md", "utf8");
    expect(referenceMd).toContain("Evidence is optional and advisory");
    expect(referenceMd).toContain("evidence-warnings.json");
    expect(referenceMd).toContain("300 characters");
  });
});
