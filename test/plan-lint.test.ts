import { describe, expect, test } from "bun:test";
import { lintAcceptanceCriteria, lintSteps } from "../src/plan-lint";
import { parsePlan } from "../src/plan";

const goodStep = (n: number) => `Edit \`src/file${n}.ts\` and run \`bun test test/file${n}.test.ts\`; expect exit 0.`;

describe("lintAcceptanceCriteria", () => {
  test("AC_UNTESTABLE: rejects short and verb-less criteria, names the id", () => {
    const out = lintAcceptanceCriteria([
      { id: "A1", criterion: "done" },
      { id: "A2", criterion: "The thing is nicely implemented and tidy" },
      { id: "A3", criterion: "`efk plan review` exits 1 and the output contains AC_UNTESTABLE" },
    ]);
    expect(out).toEqual(["AC_UNTESTABLE A1", "AC_UNTESTABLE A2"]);
  });
});

describe("lintSteps", () => {
  test("TASK_NOT_STEPPED: fewer than 3 steps, or a step lacking path or command", () => {
    const base = { role: "engineer", description: "", checks: [], rubric: [] };
    const out = lintSteps([
      { ...base, id: "ok", steps: [goodStep(1), goodStep(2), goodStep(3)] },
      { ...base, id: "none" },
      { ...base, id: "two", steps: [goodStep(1), goodStep(2)] },
      { ...base, id: "vague", steps: [goodStep(1), goodStep(2), "Make it work"] },
    ]);
    expect(out).toEqual(["TASK_NOT_STEPPED none", "TASK_NOT_STEPPED two", "TASK_NOT_STEPPED vague"]);
  });
});

describe("parsePlan steps", () => {
  const cfg = { roles: [{ id: "engineer", stage: "PRODUCE" }], checks: [] } as unknown as Parameters<typeof parsePlan>[1];
  const mk = (steps: string) => `id: p\ntier: AUTO\ntasks:\n  - id: t\n    role: engineer\n    description: x\n${steps}`;
  test("steps optional; valid array parses", () => {
    expect(parsePlan(mk(""), cfg).tasks[0]?.steps).toBeUndefined();
    expect(parsePlan(mk("    steps: [a, b]\n"), cfg).tasks[0]?.steps).toEqual(["a", "b"]);
  });
  test("non-string or non-array steps throw PLAN_INVALID", () => {
    expect(() => parsePlan(mk("    steps: [a, 3]\n"), cfg)).toThrow("steps must be an array");
    expect(() => parsePlan(mk("    steps: nope\n"), cfg)).toThrow("steps must be an array");
  });
});
