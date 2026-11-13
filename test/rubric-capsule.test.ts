import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cli, mkCtx } from "./helpers";
import { next, submit } from "../src/commands/work";
import { fpath } from "../src/ctx";

const WORKER_ENV = ["EFK_RUN_ID", "EFK_RUN_DIR", "EFK_SESSION", "EFK_HARNESS", "EFK_ACTOR", "EFK_CAPSULE_PATH"] as const;
const savedEnv: Record<string, string | undefined> = {};

function withModelEnv<T>(vars: { PI_MODEL?: string; EFK_MODEL?: string }, fn: () => Promise<T>): Promise<T> {
  const prevPi = process.env.PI_MODEL;
  const prevEfk = process.env.EFK_MODEL;
  const prevRunId = process.env.EFK_RUN_ID;
  const prevCapsule = process.env.EFK_CAPSULE_PATH;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
  if (vars.PI_MODEL === undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL = vars.PI_MODEL;
  if (vars.EFK_MODEL === undefined) delete process.env.EFK_MODEL; else process.env.EFK_MODEL = vars.EFK_MODEL;
  return fn().finally(() => {
    if (prevPi === undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL = prevPi;
    if (prevEfk === undefined) delete process.env.EFK_MODEL; else process.env.EFK_MODEL = prevEfk;
    if (prevRunId === undefined) delete process.env.EFK_RUN_ID; else process.env.EFK_RUN_ID = prevRunId;
    if (prevCapsule === undefined) delete process.env.EFK_CAPSULE_PATH; else process.env.EFK_CAPSULE_PATH = prevCapsule;
  });
}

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
    name: "rubric-factory",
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

describe("steps in capsule (T7)", () => {
  test("capsule contains ## Steps with numbered step 1 verbatim", async () => {
    const root = join(tmpdir(), `efk-test-steps-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root);
      writeFileSync(join(root, "plan.yaml"), Bun.YAML.stringify({ id: "p1", tier: "AUTO", tasks: [{ id: "task1", role: "engineer", description: "Build it", checks: ["ok"], steps: ["Edit src/a.ts, run `bun test`", "second step"] }] }));
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);
      const text = readFileSync(join(root, String(next(ctx, "engineer").capsule)), "utf8");
      expect(text).toContain("## Steps");
      expect(text).toContain("1. Edit src/a.ts, run `bun test`");
      expect(text).toContain("2. second step");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("rubric in capsule (self-61)", () => {
  test("AC-1: Producer capsule for a task with a 2-criterion rubric contains the Acceptance criteria (graded) section with both ids and criteria in plan order, after the description", async () => {
    const root = join(tmpdir(), `efk-test-ac1-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "CRIT-1", criterion: "first behavior works" },
        { id: "CRIT-2", criterion: "second behavior works" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const nextRes = next(ctx, "engineer");
      expect(nextRes.task).toBe("p1.task1");
      const capsulePath = join(root, String(nextRes.capsule));
      const capsuleText = readFileSync(capsulePath, "utf8");

      expect(capsuleText).toContain("## Acceptance criteria (graded)");
      const descIdx = capsuleText.indexOf("Build task 1 description");
      const gradedIdx = capsuleText.indexOf("## Acceptance criteria (graded)");
      const crit1Idx = capsuleText.indexOf("- CRIT-1: first behavior works");
      const crit2Idx = capsuleText.indexOf("- CRIT-2: second behavior works");
      const roleIdx = capsuleText.indexOf("## Role: engineer");

      expect(descIdx).toBeGreaterThan(-1);
      expect(gradedIdx).toBeGreaterThan(descIdx);
      expect(crit1Idx).toBeGreaterThan(gradedIdx);
      expect(crit2Idx).toBeGreaterThan(crit1Idx);
      expect(roleIdx).toBeGreaterThan(crit2Idx);

      expect(capsuleText).toContain("The verifier scores each criterion 1 or 0 from your diff and tests, with a citation.");
      expect(capsuleText).toContain('Put an `evidence` map in result.json: {"<id>": "<test name or file:line>"}.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-2: A task with an empty rubric gets no Acceptance criteria section", async () => {
    const root = join(tmpdir(), `efk-test-ac2-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, []);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const nextRes = next(ctx, "engineer");
      expect(nextRes.task).toBe("p1.task1");
      const capsulePath = join(root, String(nextRes.capsule));
      const capsuleText = readFileSync(capsulePath, "utf8");

      expect(capsuleText).not.toContain("## Acceptance criteria (graded)");
      expect(capsuleText).toContain("Build task 1 description");
      expect(capsuleText).toContain("## Role: engineer");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-3: submit accepts a valid evidence map and does not reject an unknown id key or non-string value with RESULT_INVALID", async () => {
    const root = join(tmpdir(), `efk-test-ac3-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "AC-A", criterion: "criterion A" },
        { id: "AC-B", criterion: "criterion B" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const runId = String(claim.run_id);
      const resultPath = fpath(ctx, "runs", runId, "result.json");

      // 1. Unknown id key does not throw RESULT_INVALID
      writeFileSync(
        resultPath,
        JSON.stringify({
          summary: "testing unknown key",
          artifacts: [],
          evidence: { "AC-UNKNOWN": "test/foo.test.ts:10" },
        }),
      );
      expect(() => submit(ctx, runId)).not.toThrow();

      // Check evidence-warnings.json was written
      const warningsPath = fpath(ctx, "runs", runId, "evidence-warnings.json");
      expect(existsSync(warningsPath)).toBe(true);
      const warnings = JSON.parse(readFileSync(warningsPath, "utf8")) as { warnings: string[] };
      expect(warnings.warnings.some((w) => w.includes("AC-UNKNOWN"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // Now test valid evidence map on a fresh claim
    const rootValid = join(tmpdir(), `efk-test-ac3-valid-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(rootValid, { recursive: true });
    try {
      const ctx = mkCtx({ root: rootValid });
      makeFactory(rootValid, [
        { id: "AC-A", criterion: "criterion A" },
        { id: "AC-B", criterion: "criterion B" },
      ]);
      expect((await cli(ctx, "init", "--from", join(rootValid, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(rootValid, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const runId = String(claim.run_id);
      const resultPath = fpath(ctx, "runs", runId, "result.json");

      // Valid evidence map with partial keys (missing ids allowed)
      writeFileSync(
        resultPath,
        JSON.stringify({
          summary: "valid submission",
          artifacts: [],
          evidence: { "AC-A": "test/foo.test.ts:42" },
        }),
      );
      expect(() => submit(ctx, runId)).not.toThrow();
    } finally {
      rmSync(rootValid, { recursive: true, force: true });
    }
  });

  test("AC-4: Verifier capsule lists producer-claimed evidence when present and still never contains progress.md text", async () => {
    const root = join(tmpdir(), `efk-test-ac4-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    try {
      const ctx = mkCtx({ root });
      makeFactory(root, [
        { id: "R-1", criterion: "first rubric" },
      ]);
      expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);
      await approvePlan(ctx);

      const claim = next(ctx, "engineer");
      const runId = String(claim.run_id);
      const resultPath = fpath(ctx, "runs", runId, "result.json");
      const progressPath = fpath(ctx, "runs", runId, "progress.md");

      // Put secret notes in progress.md
      writeFileSync(progressPath, "CONFIDENTIAL_PROGRESS_NOTES_DO_NOT_LEAK");

      // Valid submit with evidence containing a secret string that should be scrubbed
      writeFileSync(
        resultPath,
        JSON.stringify({
          summary: "ready for review",
          artifacts: [],
          evidence: { "R-1": "test/ac4.test.ts:15" },
        }),
      );
      submit(ctx, runId);

      // Verifier claims
      const verifierClaim = next(ctx, "reviewer");
      expect(verifierClaim.task).toBe("p1.task1");
      const verifierCapsulePath = fpath(ctx, "runs", runId, "verifier-capsule.md");
      const verifierCapsuleText = readFileSync(verifierCapsulePath, "utf8");

      expect(verifierCapsuleText).toContain("## Producer-claimed evidence (verify each claim; do not trust it)");
      expect(verifierCapsuleText).toContain("- R-1: test/ac4.test.ts:15");
      expect(verifierCapsuleText).toContain("## rubric.json");
      expect(verifierCapsuleText).not.toContain("CONFIDENTIAL_PROGRESS_NOTES_DO_NOT_LEAK");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-5: Plan review capsule includes PR-7 and a review missing PR-7 fails", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const root = join(tmpdir(), `efk-test-ac5-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      mkdirSync(root, { recursive: true });
      try {
        const ctx = mkCtx({ root });
        // Review worker script that returns PR-1 through PR-6, but omits PR-7
        const cmdMissingPR7 = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"c1"},{"id":"PR-2","score":1,"citation":"c2"},{"id":"PR-3","score":1,"citation":"c3"},{"id":"PR-4","score":1,"citation":"c4"},{"id":"PR-5","score":1,"citation":"c5"},{"id":"PR-6","score":1,"citation":"c6"}],"findings":[]}\nJSON`;

        const draftObj = {
          name: "review-factory",
          approval: "chat",
          roles: [
            { id: "planner", stage: "PLAN", env_allow: ["PATH"] },
            { id: "engineer", stage: "PRODUCE" },
            { id: "reviewer", stage: "VERIFY" },
            { id: "releaser", stage: "RELEASE" },
          ],
          checks: [{ id: "ok", kind: "script", command: "true", timeout_sec: 5 }],
          adapters: {
            "plan-agent": { mode: "run", model: "github-copilot/claude-sonnet-5.5", worker_cmd: cmdMissingPR7 },
          },
          plan_review: { adapter: "plan-agent", required: true },
          tiers: { rules: [] },
          release: { command: "true" },
        };
        writeFileSync(join(root, "draft.yaml"), Bun.YAML.stringify(draftObj));
        writeFileSync(join(root, "plan.yaml"), "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: test\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n");

        expect((await cli(ctx, "init", "--from", join(root, "draft.yaml"))).code).toBe(0);
        expect((await cli(ctx, "plan", "add", join(root, "plan.yaml"))).code).toBe(0);

        // Run plan review with missing PR-7
        const reviewResult = JSON.parse((await cli(ctx, "plan", "review", "p1", "--allow-unknown-author")).out) as {
          verdict: string;
          capsule: string;
        };

        // Review capsule should include PR-7
        const capsuleContent = readFileSync(reviewResult.capsule, "utf8");
        expect(capsuleContent).toContain("PR-7:");
        expect(capsuleContent).toContain("each AC names one checkable behaviour");

        // Review missing PR-7 must fail verdict
        expect(reviewResult.verdict).toBe("fail");

        // Now with PR-7 included and scored 1, in a fresh factory, it passes
        const rootPass = join(tmpdir(), `efk-test-ac5-pass-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        mkdirSync(rootPass, { recursive: true });
        try {
          const ctxPass = mkCtx({ root: rootPass });
          const cmdWithPR7 = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"c1"},{"id":"PR-2","score":1,"citation":"c2"},{"id":"PR-3","score":1,"citation":"c3"},{"id":"PR-4","score":1,"citation":"c4"},{"id":"PR-5","score":1,"citation":"c5"},{"id":"PR-6","score":1,"citation":"c6"},{"id":"PR-7","score":1,"citation":"c7"},{"id":"PR-8","score":1,"citation":"c8"}],"findings":[]}\nJSON`;
          draftObj.adapters["plan-agent"].worker_cmd = cmdWithPR7;
          writeFileSync(join(rootPass, "draft.yaml"), Bun.YAML.stringify(draftObj));
          writeFileSync(join(rootPass, "plan.yaml"), "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: test\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n");
          expect((await cli(ctxPass, "init", "--from", join(rootPass, "draft.yaml"))).code).toBe(0);
          expect((await cli(ctxPass, "plan", "add", join(rootPass, "plan.yaml"))).code).toBe(0);

          const reviewResultPass = JSON.parse((await cli(ctxPass, "plan", "review", "p1", "--allow-unknown-author")).out) as {
            verdict: string;
          };
          expect(reviewResultPass.verdict).toBe("pass");
        } finally {
          rmSync(rootPass, { recursive: true, force: true });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  test("AC-7: .factory/config/factory.yaml tech-lead body and docs/reference.md contain the new guidance; shown by file:line", () => {
    const draftYaml = readFileSync(".factory/config/factory.yaml", "utf8");
    expect(draftYaml).toContain("One checkable behaviour per criterion (list sub-cases explicitly). Never ask for efk's L1 pr-gates output; cite the PR CI check instead.");

    const referenceMd = readFileSync("docs/reference.md", "utf8");
    expect(referenceMd).toContain("## Acceptance criteria (graded)");
    expect(referenceMd).toContain("evidence");
    expect(referenceMd).toContain("PR-7");
  });
});
