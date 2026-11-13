import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import type { Ctx } from "../src/ctx";
import { previousAttemptSection, retryResponsesInstruction } from "../src/commands/work";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";

async function started(
  tweakDraft: (d: Record<string, unknown>) => void = () => {},
  tweakPlan: (s: string) => string = (s) => s,
): Promise<Ctx> {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx, tweakDraft));
  await cli(ctx, "plan", "add", writePlan(ctx, "plan.yaml", tweakPlan));
  await cli(ctx, "approve", "p1");
  return ctx;
}

async function pull(ctx: Ctx, role = "engineer"): Promise<{ run_id: string; capsule: string }> {
  return JSON.parse((await cli(ctx, "next", "--role", role, "--json")).out) as { run_id: string; capsule: string };
}

function writeArtifacts(ctx: Ctx, run: string, failed = 0): void {
  const dir = join(ctx.root, ".factory", "artifacts", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: 3, failed }));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
}

function writeResult(
  ctx: Ctx,
  run: string,
  responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }>,
): void {
  writeArtifacts(ctx, run, 0);
  const body: Record<string, unknown> = {
    summary: "done",
    artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`],
  };
  if (responses !== undefined) body.responses = responses;
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify(body));
}

function writeVerdict(ctx: Ctx, name: string, criteria: Array<{ id: string; score: number; citation: string }>): string {
  const p = join(ctx.root, `${name}.json`);
  writeFileSync(p, JSON.stringify({ criteria }));
  return p;
}

function taskStatus(ctx: Ctx): string {
  return replay(readEvents(ctx)).tasks["p1.build"]?.status ?? "";
}

function responsesExampleFromCapsule(capsule: string): Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }> {
  const m = /```json\n([\s\S]*?)\n```/.exec(capsule);
  if (!m) throw new Error("missing json example");
  const json = m[1];
  if (!json) throw new Error("missing json payload");
  const parsed = JSON.parse(json) as { responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }> };
  if (!Array.isArray(parsed.responses)) throw new Error("missing responses array in json example");
  return parsed.responses;
}

async function setupRetryFromFailedVerdict(): Promise<{ ctx: Ctx; retryRun: string }> {
  const ctx = await started(
    (d) => {
      d.checks = [{ id: "check-x", kind: "script", command: "false", timeout_sec: 1 }];
    },
    (s) =>
      s
        .replace("checks: [tests-pass]", "checks: [check-x]")
        .replace(
          "rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }",
          "rubric:\n      - { id: AC-1, criterion: first criterion. }\n      - { id: AC-2, criterion: second criterion. }",
        ),
  );
  const a1 = await pull(ctx);
  writeResult(ctx, a1.run_id);
  expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
  const verdict = writeVerdict(ctx, "verdict-fail", [
    { id: "AC-1", score: 1, citation: "ok" },
    { id: "AC-2", score: 0, citation: "missing test" },
  ]);
  expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);
  const a2 = await pull(ctx);
  return { ctx, retryRun: a2.run_id };
}

describe("retry responses", () => {
  test("AC-1: retry instruction text includes responses shape/rules and example ids", async () => {
    const instruction = retryResponsesInstruction(["L2:AC-2", "ERR:RESULT_INVALID"]);
    expect(instruction).toContain("responses");
    expect(instruction).toContain('{"id","action":"FIX"|"CONTEST","note","citation"}');
    expect(instruction).toContain("include a non-empty citation");
    expect(instruction).toContain("not allowed for ids that start with HUMAN:, ERR:, CONFLICT:, or BASELINE:");

    const example = responsesExampleFromCapsule(instruction);
    expect(example.map((r) => r.id)).toEqual(["L2:AC-2", "ERR:RESULT_INVALID"]);
    expect(example.every((r) => r.action === "FIX")).toBe(true);

    const { ctx, retryRun } = await setupRetryFromFailedVerdict();
    const capsule = readFileSync(join(ctx.root, ".factory", "runs", retryRun, "capsule.md"), "utf8");
    expect(capsule).toContain("responses");
    expect(capsule).toContain('{"id","action":"FIX"|"CONTEST","note","citation"}');
  });

  test("AC-2: capsule example responses submit; missing responses is RESPONSES_INCOMPLETE", async () => {
    const { ctx, retryRun } = await setupRetryFromFailedVerdict();
    const capsule = readFileSync(join(ctx.root, ".factory", "runs", retryRun, "capsule.md"), "utf8");
    const exampleResponses = responsesExampleFromCapsule(capsule).map((r) => ({ ...r, note: `handled ${r.id}` }));

    writeResult(ctx, retryRun);
    const missing = await cli(ctx, "submit", retryRun);
    expect(errCode(missing)).toBe("RESPONSES_INCOMPLETE");
    expect(taskStatus(ctx)).toBe("claimed");

    writeResult(ctx, retryRun, exampleResponses);
    expect((await cli(ctx, "submit", retryRun)).code).toBe(0);
    expect(taskStatus(ctx)).toBe("submitted");
  });

  test("AC-3: no-failure previous attempt keeps '- no recorded failures' and no responses block", async () => {
    const ctx = await started();
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id);
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    const verdict = writeVerdict(ctx, "verdict-pass-ac3", [{ id: "R1", score: 1, citation: "ok" }]);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);

    const section = previousAttemptSection(ctx, a1.run_id);
    expect(section).toContain("- no recorded failures");
    expect(section).not.toContain("Add `responses` to result.json for retry submit:");
  });

  test("AC-4: instruction text lives in previousAttemptSection and submit validation string remains present", () => {
    const work = readFileSync(join(import.meta.dir, "..", "src", "commands", "work.ts"), "utf8");
    expect(work).toContain("export function previousAttemptSection(ctx: Ctx, run: string): string");
    expect(work).toContain("retryResponsesInstruction(ids)");
    expect(work).toContain("const responsesInvalid = (why: string) => new EfkError(\"RESPONSES_INCOMPLETE\"");
  });
  test("AC-8: retry capsules include id-prefixed previous-attempt lines for L1/L2, human rejection, and conflict", async () => {
    const l1l2 = await setupRetryFromFailedVerdict();
    const cap1 = readFileSync(join(l1l2.ctx.root, ".factory", "runs", l1l2.retryRun, "capsule.md"), "utf8");
    expect(cap1).toContain("L1:check-x");
    expect(cap1).toContain("L2:AC-2");

    const humanCtx = await started((d) => {
      d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
    });
    const h1 = await pull(humanCtx);
    writeResult(humanCtx, h1.run_id);
    expect((await cli(humanCtx, "submit", h1.run_id)).code).toBe(0);
    const hVerdict = writeVerdict(humanCtx, "verdict-pass", [{ id: "R1", score: 1, citation: "ok" }]);
    expect((await cli(humanCtx, "verify", h1.run_id, "--verdict", hVerdict)).code).toBe(0);
    expect((await cli(humanCtx, "reject", h1.run_id, "--reason", "no")).code).toBe(0);
    rmSync(join(humanCtx.root, ".factory", "runs", h1.run_id, "verdict.json"));
    const h2 = await pull(humanCtx);
    const cap2 = readFileSync(join(humanCtx.root, ".factory", "runs", h2.run_id, "capsule.md"), "utf8");
    expect(cap2).toContain("HUMAN:rejection");

    const conflictCtx = await started((d) => {
      d.release = { command: "sh -c 'exit 12'" };
    });
    const c1 = await pull(conflictCtx);
    writeResult(conflictCtx, c1.run_id);
    expect((await cli(conflictCtx, "submit", c1.run_id)).code).toBe(0);
    const cVerdict = writeVerdict(conflictCtx, "verdict-pass-2", [{ id: "R1", score: 1, citation: "ok" }]);
    expect((await cli(conflictCtx, "verify", c1.run_id, "--verdict", cVerdict)).code).toBe(0);
    expect((await cli(conflictCtx, "release", c1.run_id)).code).toBe(0);
    const c2 = await pull(conflictCtx);
    const cap3 = readFileSync(join(conflictCtx.root, ".factory", "runs", c2.run_id, "capsule.md"), "utf8");
    expect(cap3).toContain("CONFLICT:main");
  });

  test("AC-9: submit enforces retry responses for missing/duplicate/unknown ids and keeps task claimed; complete responses submit", async () => {
    const { ctx, retryRun } = await setupRetryFromFailedVerdict();

    writeResult(ctx, retryRun, [{ id: "L1:check-x", action: "FIX", note: "fixed" }]);
    const missing = await cli(ctx, "submit", retryRun);
    expect(errCode(missing)).toBe("RESPONSES_INCOMPLETE");
    expect(taskStatus(ctx)).toBe("claimed");

    writeResult(ctx, retryRun, [
      { id: "L1:check-x", action: "FIX", note: "fixed" },
      { id: "L1:check-x", action: "FIX", note: "fixed again" },
      { id: "L2:AC-2", action: "FIX", note: "fixed" },
    ]);
    const dup = await cli(ctx, "submit", retryRun);
    expect(errCode(dup)).toBe("RESPONSES_INCOMPLETE");
    expect(taskStatus(ctx)).toBe("claimed");

    writeResult(ctx, retryRun, [
      { id: "L1:check-x", action: "FIX", note: "fixed" },
      { id: "L2:AC-2", action: "FIX", note: "fixed" },
      { id: "L2:AC-999", action: "FIX", note: "unknown" },
    ]);
    const unknown = await cli(ctx, "submit", retryRun);
    expect(errCode(unknown)).toBe("RESPONSES_INCOMPLETE");
    expect(taskStatus(ctx)).toBe("claimed");

    writeResult(ctx, retryRun, [
      { id: "L1:check-x", action: "FIX", note: "fixed" },
      { id: "L2:AC-2", action: "FIX", note: "fixed" },
    ]);
    expect((await cli(ctx, "submit", retryRun)).code).toBe(0);
    expect(taskStatus(ctx)).toBe("submitted");
  });

  test("AC-10: CONTEST requires citation and is forbidden for HUMAN:*, ERR:*, and CONFLICT:* ids", async () => {
    const l2 = await setupRetryFromFailedVerdict();
    writeResult(l2.ctx, l2.retryRun, [
      { id: "L1:check-x", action: "FIX", note: "fixed" },
      { id: "L2:AC-2", action: "CONTEST", note: "disagree", citation: "" },
    ]);
    expect(errCode(await cli(l2.ctx, "submit", l2.retryRun))).toBe("RESPONSES_INCOMPLETE");
    expect(taskStatus(l2.ctx)).toBe("claimed");

    const errCtx = await started();
    const e1 = await pull(errCtx);
    expect(errCode(await cli(errCtx, "submit", e1.run_id))).toBe("RESULT_INVALID");
    const e2 = await pull(errCtx);
    writeResult(errCtx, e2.run_id, [{ id: "ERR:RESULT_INVALID", action: "CONTEST", note: "retry", citation: "x" }]);
    expect(errCode(await cli(errCtx, "submit", e2.run_id))).toBe("RESPONSES_INCOMPLETE");

    const humanCtx = await started((d) => {
      d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
    });
    const h1 = await pull(humanCtx);
    writeResult(humanCtx, h1.run_id);
    expect((await cli(humanCtx, "submit", h1.run_id)).code).toBe(0);
    const hVerdict = writeVerdict(humanCtx, "h-v", [{ id: "R1", score: 1, citation: "ok" }]);
    expect((await cli(humanCtx, "verify", h1.run_id, "--verdict", hVerdict)).code).toBe(0);
    expect((await cli(humanCtx, "reject", h1.run_id, "--reason", "no")).code).toBe(0);
    rmSync(join(humanCtx.root, ".factory", "runs", h1.run_id, "verdict.json"));
    const h2 = await pull(humanCtx);
    writeResult(humanCtx, h2.run_id, [{ id: "HUMAN:rejection", action: "CONTEST", note: "contest", citation: "x" }]);
    expect(errCode(await cli(humanCtx, "submit", h2.run_id))).toBe("RESPONSES_INCOMPLETE");

    const conflictCtx = await started((d) => {
      d.release = { command: "sh -c 'exit 12'" };
    });
    const c1 = await pull(conflictCtx);
    writeResult(conflictCtx, c1.run_id);
    expect((await cli(conflictCtx, "submit", c1.run_id)).code).toBe(0);
    const cVerdict = writeVerdict(conflictCtx, "c-v", [{ id: "R1", score: 1, citation: "ok" }]);
    expect((await cli(conflictCtx, "verify", c1.run_id, "--verdict", cVerdict)).code).toBe(0);
    expect((await cli(conflictCtx, "release", c1.run_id)).code).toBe(0);
    const c2 = await pull(conflictCtx);
    writeResult(conflictCtx, c2.run_id, [{ id: "CONFLICT:main", action: "CONTEST", note: "contest", citation: "x" }]);
    expect(errCode(await cli(conflictCtx, "submit", c2.run_id))).toBe("RESPONSES_INCOMPLETE");
  });

  test("AC-11: first attempt submit is unchanged and accepts result.json without responses", async () => {
    const ctx = await started();
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id);
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect(taskStatus(ctx)).toBe("submitted");
  });

  test("AC-18-T2: docs/reference.md documents retry response fields and RESPONSES_INCOMPLETE", () => {
    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("result.json.responses");
    expect(ref).toContain("{\"id\",\"action\":\"FIX\"|\"CONTEST\",\"note\",\"citation?\"}");
    expect(ref).toContain("RESPONSES_INCOMPLETE");
  });

  test("AC-21: verifier capsule includes CONTEST guidance on retries only", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id);
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const verify1 = await pull(ctx, "reviewer");
    const verify1Path = join(ctx.root, verify1.capsule);
    expect(existsSync(verify1Path)).toBe(true);
    const line = "A CONTEST response is valid only if its citation supports it; otherwise score the criterion 0.";
    expect(readFileSync(verify1Path, "utf8")).not.toContain(line);

    const failVerdict = writeVerdict(ctx, "r1-fail", [{ id: "R1", score: 0, citation: "missing" }]);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", failVerdict)).code).toBe(0);

    const a2 = await pull(ctx);
    writeResult(ctx, a2.run_id, [{ id: "L2:R1", action: "FIX", note: "added test" }]);
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);

    const verify2 = await pull(ctx, "reviewer");
    const verify2Text = readFileSync(join(ctx.root, verify2.capsule), "utf8");
    expect(verify2Text).toContain(line);
  });
});
