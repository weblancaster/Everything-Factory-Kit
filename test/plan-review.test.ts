import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, env, errCode, fakePrompter, mkCtx } from "./helpers";
import { readEvents, type Envelope } from "../src/events";
import { replay } from "../src/replay";
import { sha256 } from "../src/hash";
import { buildView } from "../src/watch/model";
import { validateConfig } from "../src/config";

type Obj = Record<string, unknown>;

const errMessage = (r: { err: string }): string => (JSON.parse(r.err) as { message: string }).message;

function writeDraft(
  ctxRoot: string,
  workerCmd: string,
  opts: { model?: string; approval?: "chat" | "tty"; required?: boolean; planEnvAllow?: string[]; adapterRoleEnvAllow?: string[]; bindAdapterToPlanRole?: boolean } = {},
): string {
  const draft: Obj = {
    name: "review-factory",
    approval: opts.approval ?? "chat",
    index: "# R",
    roles: [
      { id: "planner", stage: "PLAN", ...(opts.bindAdapterToPlanRole === false ? {} : { adapter: "plan-agent" }), env_allow: opts.planEnvAllow ?? ["PATH"] },
      ...(opts.bindAdapterToPlanRole === false ? [{ id: "plan-runner", stage: "VERIFY", adapter: "plan-agent", env_allow: opts.adapterRoleEnvAllow ?? ["PATH"] }] : []),
      { id: "engineer", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ],
    checks: [{ id: "ok", kind: "script", command: "true", timeout_sec: 5 }],
    adapters: {
      "plan-agent": { mode: "run", model: opts.model ?? "github-copilot/claude-sonnet-5.5", worker_cmd: workerCmd },
    },
    ...(opts.required === false ? {} : { plan_review: { adapter: "plan-agent", required: true } }),
    tiers: { rules: [] },
    release: { command: "true" },
  };
  const p = join(ctxRoot, "draft.yaml");
  writeFileSync(p, Bun.YAML.stringify(draft));
  return p;
}

function writePlan(ctxRoot: string, body = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: x\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n"): string {
  const p = join(ctxRoot, "plan.yaml");
  writeFileSync(p, body);
  return p;
}

function writeResponses(ctxRoot: string, body: string): string {
  const p = join(ctxRoot, "responses.yaml");
  writeFileSync(p, body);
  return p;
}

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

describe("plan review", () => {
  test("plan add records author_model from env and plan review gates approve/pending", async () => {
    await withModelEnv({ PI_MODEL: "github-copilot/gpt-5.3-codex", EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: null });
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[{"id":"F-1","severity":"note","text":"tighten acceptance wording"}]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);

      const added = readEvents(ctx).find((e) => e.event === "plan_added" && e.plan_id === "p1");
      expect(added?.author_model).toBe("github-copilot/gpt-5.3-codex");

      expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", "deadbeef"))).toBe("PLAN_NOT_REVIEWED");
      const pendingBefore = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
      expect(pendingBefore.items.find((i) => i.kind === "plan" && i.id === "p1")).toBeUndefined();

      const review = JSON.parse((await cli(ctx, "plan", "review", "p1")).out) as { verdict: string; review_path: string; notes: number; reviewer_model: string; capsule: string; plan_sha256: string };
      expect(review.verdict).toBe("pass");
      expect(review.notes).toBe(1);
      expect(review.reviewer_model).toBe("github-copilot/claude-sonnet-5.5");
      const reviewBytes = readFileSync(review.review_path, "utf8");
      const capsule = readFileSync(review.capsule, "utf8");
      expect(capsule).toContain("## Plan body");
      expect(capsule).toContain("id: p1");
      for (const id of ["PR-1", "PR-2", "PR-3", "PR-4", "PR-5", "PR-6", "PR-7", "PR-8"]) expect(capsule).toContain(id);
      expect(capsule).toContain("## PLAN role body");
      expect(capsule).toContain(readFileSync(join(ctx.root, ".factory", "roles", "planner.md"), "utf8").trim());
      expect(capsule).toContain("## FACTORY.md");
      expect(capsule).toContain(readFileSync(join(ctx.root, "FACTORY.md"), "utf8").trim());

      const reviewedEvent = readEvents(ctx).filter((e) => e.event === "plan_reviewed").at(-1);
      expect(reviewedEvent?.plan_sha256).toBe(review.plan_sha256);

      const pendingAfter = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string; summary: string; confirm: string; command: string }[] };
      const planItem = pendingAfter.items.find((i) => i.kind === "plan" && i.id === "p1");
      expect(planItem?.summary).toContain("reviewed by github-copilot/claude-sonnet-5.5; 1 notes");
      const body = replay(readEvents(ctx)).plans.p1!.plan_body!;
      expect(planItem?.confirm).toBe(sha256(`${body}\n${reviewBytes}`).slice(0, 8));
      expect(planItem?.command).toContain(`--confirm ${planItem?.confirm}`);
    });
  });

  test("T8: plan review rejects untestable ACs and unstepped tasks without spawning the reviewer", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx();
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, "false"))).code).toBe(0);
      const vague = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: x\n    checks: [ok]\n    rubric:\n      - { id: R1, criterion: done }\n";
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root, vague))).code).toBe(0);
      const r1 = await cli(ctx, "plan", "review", "p1", "--allow-unknown-author");
      expect(errCode(r1)).toBe("AC_UNTESTABLE");
      expect(errMessage(r1)).toContain("AC_UNTESTABLE R1");

      const unstepped = "id: p2\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: x\n    checks: [ok]\n    steps: [\"Make it work\"]\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n";
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root, unstepped))).code).toBe(0);
      const r2 = await cli(ctx, "plan", "review", "p2", "--allow-unknown-author");
      expect(errCode(r2)).toBe("TASK_NOT_STEPPED");
      expect(errMessage(r2)).toContain("TASK_NOT_STEPPED build");
    });
  });

  test("same-family and unknown-model independence checks", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/gpt-4.1" });
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"},{"id":"PR-8","score":1,"citation":"x"}],"findings":[]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd, { model: "github-copilot/gpt-5.3-codex" }))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
      const same = await cli(ctx, "plan", "review", "p1");
      expect(same.code).toBe(1);
      expect(errCode(same)).toBe("PLAN_REVIEW_NOT_INDEPENDENT");

      const ctx2 = mkCtx();
      expect((await cli(ctx2, "init", "--from", writeDraft(ctx2.root, cmd))).code).toBe(0);
      expect((await cli(ctx2, "plan", "add", writePlan(ctx2.root))).code).toBe(0);
      const unknown = await cli(ctx2, "plan", "review", "p1");
      expect(unknown.code).toBe(1);
      expect(errCode(unknown)).toBe("PLAN_REVIEW_NOT_INDEPENDENT");
      const ok = JSON.parse((await cli(ctx2, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string };
      expect(ok.verdict).toBe("pass");
      const reviewed = readEvents(ctx2).filter((e) => e.event === "plan_reviewed").at(-1)!;
      expect(reviewed.allow_unknown_author).toBe(true);
    });
  });

  test("invalid review output, failing rubric rows, and timeout emit fail verdicts", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const invalid = mkCtx({ model: "github-copilot/o3" });
      expect((await cli(invalid, "init", "--from", writeDraft(invalid.root, "echo nope"))).code).toBe(0);
      expect((await cli(invalid, "plan", "add", writePlan(invalid.root))).code).toBe(0);
      const bad = JSON.parse((await cli(invalid, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; error_code: string };
      expect(bad.verdict).toBe("fail");
      expect(bad.error_code).toBe("REVIEW_INVALID");

      const scoreZero = mkCtx({ model: "github-copilot/o3" });
      const scoreZeroCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":0,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[]}\nJSON`;
      expect((await cli(scoreZero, "init", "--from", writeDraft(scoreZero.root, scoreZeroCmd))).code).toBe(0);
      expect((await cli(scoreZero, "plan", "add", writePlan(scoreZero.root))).code).toBe(0);
      expect((JSON.parse((await cli(scoreZero, "plan", "review", "p1")).out) as { verdict: string }).verdict).toBe("fail");

      const missingCitation = mkCtx({ model: "github-copilot/o3" });
      const missingCitationCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":""},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[]}\nJSON`;
      expect((await cli(missingCitation, "init", "--from", writeDraft(missingCitation.root, missingCitationCmd))).code).toBe(0);
      expect((await cli(missingCitation, "plan", "add", writePlan(missingCitation.root))).code).toBe(0);
      expect((JSON.parse((await cli(missingCitation, "plan", "review", "p1")).out) as { verdict: string }).verdict).toBe("fail");

      const blocker = mkCtx({ model: "github-copilot/o3" });
      const blockerCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[{"id":"F-1","severity":"blocker","text":"missing blast-radius file"}]}\nJSON`;
      expect((await cli(blocker, "init", "--from", writeDraft(blocker.root, blockerCmd))).code).toBe(0);
      expect((await cli(blocker, "plan", "add", writePlan(blocker.root))).code).toBe(0);
      const blockerResult = JSON.parse((await cli(blocker, "plan", "review", "p1")).out) as { verdict: string; blockers: number };
      expect(blockerResult.verdict).toBe("fail");
      expect(blockerResult.blockers).toBe(1);

      const timeout = mkCtx({ model: "github-copilot/o3" });
      const draft = Bun.YAML.parse(readFileSync(writeDraft(timeout.root, "sleep 2"), "utf8")) as Obj;
      const budgets = (typeof draft.budgets === "object" && draft.budgets !== null ? draft.budgets : {}) as Obj;
      budgets.wall_sec = 1;
      draft.budgets = budgets;
      const draftPath = join(timeout.root, "draft-timeout.yaml");
      writeFileSync(draftPath, Bun.YAML.stringify(draft));
      expect((await cli(timeout, "init", "--from", draftPath)).code).toBe(0);
      expect((await cli(timeout, "plan", "add", writePlan(timeout.root))).code).toBe(0);
      const t = JSON.parse((await cli(timeout, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; error_code: string };
      expect(t.verdict).toBe("fail");
      expect(t.error_code).toBe("REVIEW_TIMEOUT");
    });
  });

  test("AC-12: fresh reviews require finding ids and reject duplicates", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const missingId = mkCtx({ model: "github-copilot/o3" });
      const missingIdCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"}],"findings":[{"severity":"blocker","text":"missing id"}]}\nJSON`;
      expect((await cli(missingId, "init", "--from", writeDraft(missingId.root, missingIdCmd))).code).toBe(0);
      expect((await cli(missingId, "plan", "add", writePlan(missingId.root))).code).toBe(0);
      const missing = JSON.parse((await cli(missingId, "plan", "review", "p1", "--allow-unknown-author")).out) as { error_code: string; verdict: string };
      expect(missing.verdict).toBe("fail");
      expect(missing.error_code).toBe("REVIEW_INVALID");

      const duplicateId = mkCtx({ model: "github-copilot/o3" });
      const duplicateCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"}],"findings":[{"id":"F-1","severity":"blocker","text":"one"},{"id":"F-1","severity":"note","text":"dup"}]}\nJSON`;
      expect((await cli(duplicateId, "init", "--from", writeDraft(duplicateId.root, duplicateCmd))).code).toBe(0);
      expect((await cli(duplicateId, "plan", "add", writePlan(duplicateId.root))).code).toBe(0);
      const dup = JSON.parse((await cli(duplicateId, "plan", "review", "p1", "--allow-unknown-author")).out) as { error_code: string; verdict: string };
      expect(dup.verdict).toBe("fail");
      expect(dup.error_code).toBe("REVIEW_INVALID");
    });
  });

  test("AC-13: revisions answer blocker ids and carry findings + responses into next review capsule", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/o3" });
      const cmd = `if grep -q "## Prior findings and responses" {capsule_path}; then\ncat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"}],"findings":[]}\nJSON\nelse\ncat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"}],"findings":[{"id":"F-1","severity":"blocker","text":"scope is unclear"},{"id":"F-2","severity":"blocker","text":"contest me"}]}\nJSON\nfi`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
      const failed = JSON.parse((await cli(ctx, "plan", "review", "p1")).out) as { verdict: string; blockers: number };
      expect(failed.verdict).toBe("fail");
      expect(failed.blockers).toBe(2);

      const revisedBody = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: revised\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n";
      const missing = await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody));
      expect(missing.code).toBe(1);
      expect(errCode(missing)).toBe("RESPONSES_INCOMPLETE");
      const eventsAfterMissing = readEvents(ctx).filter((e) => e.event === "plan_revised" && e.plan_id === "p1");
      expect(eventsAfterMissing.length).toBe(0);

      const incompleteResponses = writeResponses(ctx.root, "responses:\n  - id: F-1\n    action: FIX\n    note: tightened wording\n");
      const incomplete = await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody), "--responses", incompleteResponses);
      expect(incomplete.code).toBe(1);
      expect(errCode(incomplete)).toBe("RESPONSES_INCOMPLETE");

      const completeResponses = writeResponses(ctx.root, "responses:\n  - id: F-1\n    action: FIX\n    note: tightened wording\n  - id: F-2\n    action: CONTEST\n    note: this is already covered\n    citation: plan.yaml:8\n");
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody), "--responses", completeResponses)).code).toBe(0);
      const revised = readEvents(ctx).filter((e) => e.event === "plan_revised" && e.plan_id === "p1");
      expect(revised.length).toBe(1);

      const secondReview = JSON.parse((await cli(ctx, "plan", "review", "p1")).out) as { capsule: string };
      const secondCapsule = readFileSync(secondReview.capsule, "utf8");
      expect(secondCapsule).toContain("## Prior findings and responses");
      expect(secondCapsule).toContain("- F-1 [blocker]: scope is unclear");
      expect(secondCapsule).toContain("response: FIX — tightened wording");
      expect(secondCapsule).toContain("- F-2 [blocker]: contest me");
      expect(secondCapsule).toContain("response: CONTEST — this is already covered (citation: plan.yaml:8)");
    });
  });

  test("AC-14: legacy failed review without finding ids allows revision and warns", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/o3" });
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, "true"))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);

      const board = replay(readEvents(ctx));
      const sha = board.plans.p1!.latest_sha256!;
      const reviewDir = join(ctx.root, ".factory", "plan-reviews", "p1", sha.slice(0, 8));
      mkdirSync(reviewDir, { recursive: true });
      writeFileSync(join(reviewDir, "plan-review.json"), "{\"criteria\":[],\"findings\":[{\"severity\":\"blocker\",\"text\":\"legacy blocker\"}]}\n");

      const seq = readEvents(ctx).at(-1)?.seq ?? 0;
      appendFileSync(
        join(ctx.root, ".factory", "events.jsonl"),
        `${JSON.stringify(env(seq + 1, "plan_reviewed", { plan_id: "p1", plan_sha256: sha, reviewed_sha256: sha, review_verdict: "fail", reviewer_model: "legacy", blocker_count: 1, note_count: 0 }))}\n`,
      );

      const revisedBody = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: revised\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n";
      const revised = await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody));
      expect(revised.code).toBe(0);
      expect(revised.err).toContain("WARN prior failed review has blocker findings without stable ids");
    });
  });

  test("AC-18-T3: docs/reference.md documents responses and finding ids", () => {
    const reference = readFileSync(join(import.meta.dir, "../docs/reference.md"), "utf8");
    expect(reference).toContain("--responses <responses.yaml>");
    expect(reference).toContain("RESPONSES_INCOMPLETE");
    expect(reference).toContain("findings");
    expect(reference).toContain("\"id\"");
    expect(reference).toContain("CONTEST");
  });

  test("AC-22: plan-review capsule tells reviewer to re-raise rejected CONTEST as a new blocker", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/o3" });
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"}],"findings":[{"id":"F-1","severity":"blocker","text":"contest me"}]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
      expect((await cli(ctx, "plan", "review", "p1")).code).toBe(0);

      const revisedBody = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: revised\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n";
      const responses = writeResponses(ctx.root, "responses:\n  - id: F-1\n    action: CONTEST\n    note: reviewer misunderstood\n    citation: plan.yaml:3\n");
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody), "--responses", responses)).code).toBe(0);

      const next = JSON.parse((await cli(ctx, "plan", "review", "p1")).out) as { capsule: string };
      const capsule = readFileSync(next.capsule, "utf8");
      expect(capsule).toContain("If you reject a CONTEST response, re-raise it as a NEW blocker finding with a new id.");
      expect(capsule).toContain("- F-1 [blocker]: contest me");
      expect(capsule).toContain("response: CONTEST — reviewer misunderstood (citation: plan.yaml:3)");
    });
  });

  test("config validation enforces plan_review adapter exists and is run mode", async () => {
    const ctx = mkCtx();
    const bad1 = join(ctx.root, "bad1.yaml");
    writeFileSync(bad1, Bun.YAML.stringify({
      name: "x",
      roles: [{ id: "p", stage: "PLAN" }, { id: "e", stage: "PRODUCE" }, { id: "v", stage: "VERIFY" }, { id: "r", stage: "RELEASE" }],
      checks: [{ id: "ok", kind: "script", command: "true" }],
      adapters: {},
      plan_review: { adapter: "missing", required: true },
      tiers: { rules: [] },
      release: { command: "true" },
    }));
    expect(errCode(await cli(ctx, "validate", bad1))).toBe("CONFIG_INVALID");

    const bad2 = join(ctx.root, "bad2.yaml");
    writeFileSync(bad2, Bun.YAML.stringify({
      name: "x",
      roles: [{ id: "p", stage: "PLAN" }, { id: "e", stage: "PRODUCE" }, { id: "v", stage: "VERIFY" }, { id: "r", stage: "RELEASE" }],
      checks: [{ id: "ok", kind: "script", command: "true" }],
      adapters: { puller: { mode: "pull" } },
      plan_review: { adapter: "puller", required: true },
      tiers: { rules: [] },
      release: { command: "true" },
    }));
    expect(errCode(await cli(ctx, "validate", bad2))).toBe("CONFIG_INVALID");
  });

  test("doctor warns when plan-review env_allow omits PATH (adapter-bound role or PLAN fallback)", async () => {
    const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`;

    const missingOnPlan = mkCtx();
    expect((await cli(missingOnPlan, "init", "--from", writeDraft(missingOnPlan.root, cmd, { planEnvAllow: ["HOME"] }))).code).toBe(0);
    const d1 = await cli(missingOnPlan, "doctor");
    expect(d1.out).toContain("WARN PLAN_REVIEW_ENV_NO_PATH");
    expect(d1.out).toContain("role planner");

    const missingOnAdapterRole = mkCtx();
    expect((await cli(
      missingOnAdapterRole,
      "init",
      "--from",
      writeDraft(missingOnAdapterRole.root, cmd, { bindAdapterToPlanRole: false, planEnvAllow: ["PATH"], adapterRoleEnvAllow: ["HOME"] }),
    )).code).toBe(0);
    const d2 = await cli(missingOnAdapterRole, "doctor");
    expect(d2.out).toContain("WARN PLAN_REVIEW_ENV_NO_PATH");
    expect(d2.out).toContain("role plan-runner");

    const hasPath = mkCtx();
    expect((await cli(hasPath, "init", "--from", writeDraft(hasPath.root, cmd, { bindAdapterToPlanRole: false, adapterRoleEnvAllow: ["PATH", "HOME"] }))).code).toBe(0);
    expect((await cli(hasPath, "doctor")).out).not.toContain("PLAN_REVIEW_ENV_NO_PATH");
  });

  test("when plan_review is absent, approve and pending behave like today", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/o3" });
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd, { required: false }))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
      const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string; confirm: string }[] };
      const planItem = pending.items.find((i) => i.kind === "plan" && i.id === "p1");
      expect(planItem).toBeDefined();
      expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planItem!.confirm)).code).toBe(0);
    });
  });

  test("tty approve is gated by review and revising a plan voids passing review", async () => {
    await withModelEnv({ PI_MODEL: undefined, EFK_MODEL: undefined }, async () => {
      const ctx = mkCtx({ model: "github-copilot/o3" });
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd, { approval: "tty" }))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);

      expect(errCode(await cli(ctx, "approve", "p1"))).toBe("PLAN_NOT_REVIEWED");
      expect((await cli(ctx, "plan", "review", "p1")).code).toBe(0);
      expect((await cli(ctx, "approve", "p1")).code).toBe(0);

      const revisedBody = "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: revised\n    checks: [ok]\n    steps:\n      - \"Edit src/a.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/b.ts and run `bun test`; expect exit 0.\"\n      - \"Edit src/c.ts and run `bun test`; expect exit 0.\"\n    rubric:\n      - { id: R1, criterion: The command exits 0 and the output contains done }\n";
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root, revisedBody))).code).toBe(0);
      expect(errCode(await cli(ctx, "approve", "p1"))).toBe("PLAN_NOT_REVIEWED");
      const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
      expect(pending.items.find((i) => i.kind === "plan" && i.id === "p1")).toBeUndefined();
    });
  });

  test("older plan_added events without author_model still replay", () => {
    const oldEvent = env(1, "plan_added", {
      plan_id: "p-old",
      plan_sha256: "a".repeat(64),
      plan_body: "id: p-old\n",
    });
    const board = replay([oldEvent]);
    expect(board.plans["p-old"]?.latest_sha256).toBe("a".repeat(64));
    expect(board.plans["p-old"]?.plan_body).toBe("id: p-old\n");
  });

  test("AC-1: default readiness lens has no software wording", () => {
    const text = readFileSync(join(import.meta.dir, "../templates/plan-review/readiness.yaml"), "utf8");
    expect(/\b(diff|file:line|pull request|PR base)\b/i.test(text)).toBe(false);
  });

  test("AC-2/AC-19: default and builtin readiness require PR-1..PR-8", async () => {
    const ctx = mkCtx({ model: "github-copilot/o3" });
    const passCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"},{"id":"PR-8","score":1,"citation":"x"}],"findings":[]}\nJSON`;
    expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, passCmd))).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
    const pass = JSON.parse((await cli(ctx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; capsule: string };
    expect(pass.verdict).toBe("pass");
    const capsule = readFileSync(pass.capsule, "utf8");
    for (const id of ["PR-1", "PR-2", "PR-3", "PR-4", "PR-5", "PR-6", "PR-7", "PR-8"]) expect(capsule).toContain(id);

    const ctxFail = mkCtx({ model: "github-copilot/o3" });
    const failCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"}],"findings":[]}\nJSON`;
    const builtInDraft = writeDraft(ctxFail.root, failCmd);
    const builtInRaw = Bun.YAML.parse(readFileSync(builtInDraft, "utf8")) as Record<string, unknown>;
    (builtInRaw.plan_review as Record<string, unknown>).lenses = [{ id: "readiness", standard: "builtin:readiness" }];
    writeFileSync(builtInDraft, Bun.YAML.stringify(builtInRaw));
    expect((await cli(ctxFail, "init", "--from", builtInDraft)).code).toBe(0);
    expect((await cli(ctxFail, "plan", "add", writePlan(ctxFail.root))).code).toBe(0);
    const fail = JSON.parse((await cli(ctxFail, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string };
    expect(fail.verdict).toBe("fail");

    const ctxBadBuiltin = mkCtx();
    const badDraft = writeDraft(ctxBadBuiltin.root, passCmd);
    const badRaw = Bun.YAML.parse(readFileSync(badDraft, "utf8")) as Record<string, unknown>;
    (badRaw.plan_review as Record<string, unknown>).lenses = [{ id: "x", standard: "builtin:nope" }];
    writeFileSync(badDraft, Bun.YAML.stringify(badRaw));
    expect(errCode(await cli(ctxBadBuiltin, "validate", badDraft))).toBe("CONFIG_INVALID");
  });

  test("AC-3: configured lenses replace default and prefix criterion ids", async () => {
    const setup = (ctx: ReturnType<typeof mkCtx>, planReviewJson: string) => {
      mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
      writeFileSync(join(ctx.root, "plan-review", "software.yaml"), "criteria:\n  - id: SW-1\n    criterion: software-only check\n");
      const draftPath = writeDraft(ctx.root, planReviewJson);
      const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
      (raw.plan_review as Record<string, unknown>).lenses = [
        { id: "readiness", standard: "builtin:readiness" },
        { id: "software", standard: "plan-review/software.yaml" },
      ];
      writeFileSync(draftPath, Bun.YAML.stringify(raw));
      return draftPath;
    };

    const passCtx = mkCtx({ model: "github-copilot/o3" });
    const passCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"readiness/PR-1","score":1,"citation":"x"},{"id":"readiness/PR-2","score":1,"citation":"x"},{"id":"readiness/PR-3","score":1,"citation":"x"},{"id":"readiness/PR-4","score":1,"citation":"x"},{"id":"readiness/PR-5","score":1,"citation":"x"},{"id":"readiness/PR-6","score":1,"citation":"x"},{"id":"readiness/PR-7","score":1,"citation":"x"},{"id":"readiness/PR-8","score":1,"citation":"x"},{"id":"software/SW-1","score":1,"citation":"x"}],"findings":[]}\nJSON`;
    const passDraft = setup(passCtx, passCmd);
    expect((await cli(passCtx, "init", "--from", passDraft)).code).toBe(0);
    expect((await cli(passCtx, "plan", "add", writePlan(passCtx.root))).code).toBe(0);
    const ok = JSON.parse((await cli(passCtx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; capsule: string };
    expect(ok.verdict).toBe("pass");
    expect(readFileSync(ok.capsule, "utf8")).toContain("software/SW-1");

    const failCtx = mkCtx({ model: "github-copilot/o3" });
    const failCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"readiness/PR-1","score":1,"citation":"x"},{"id":"readiness/PR-2","score":1,"citation":"x"},{"id":"readiness/PR-3","score":1,"citation":"x"},{"id":"readiness/PR-4","score":1,"citation":"x"},{"id":"readiness/PR-5","score":1,"citation":"x"},{"id":"readiness/PR-6","score":1,"citation":"x"},{"id":"readiness/PR-7","score":1,"citation":"x"},{"id":"readiness/PR-8","score":1,"citation":"x"},{"id":"software/SW-1","score":0,"citation":"x"}],"findings":[]}\nJSON`;
    const failDraft = setup(failCtx, failCmd);
    expect((await cli(failCtx, "init", "--from", failDraft)).code).toBe(0);
    expect((await cli(failCtx, "plan", "add", writePlan(failCtx.root))).code).toBe(0);
    const failed = JSON.parse((await cli(failCtx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string };
    expect(failed.verdict).toBe("fail");
  });

  test("AC-4: missing lens file is CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "readiness", standard: "plan-review/missing.yaml" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("AC-4: lens path escaping config dir is CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "readiness", standard: "../x.md" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("AC-4: absolute lens path is CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "readiness", standard: join(ctx.root, "plan-review", "abs.yaml") }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("AC-4: max_rounds 0 is CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).max_rounds = 0;
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("AC-4: max_rounds as string is CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).max_rounds = "2";
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("AC-5: max_rounds caps after two non-timeout fail reviews", async () => {
    const capCtx = mkCtx({ model: "github-copilot/o3" });
    const failCmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"},{"id":"PR-8","score":1,"citation":"x"}],"findings":[{"id":"F-1","severity":"blocker","text":"nope"}]}\nJSON`;
    const capDraft = writeDraft(capCtx.root, failCmd);
    const capRaw = Bun.YAML.parse(readFileSync(capDraft, "utf8")) as Record<string, unknown>;
    (capRaw.plan_review as Record<string, unknown>).max_rounds = 2;
    writeFileSync(capDraft, Bun.YAML.stringify(capRaw));

    expect((await cli(capCtx, "init", "--from", capDraft)).code).toBe(0);
    expect((await cli(capCtx, "plan", "add", writePlan(capCtx.root))).code).toBe(0);
    expect((JSON.parse((await cli(capCtx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string }).verdict).toBe("fail");
    expect((JSON.parse((await cli(capCtx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string }).verdict).toBe("fail");
    const capped = await cli(capCtx, "plan", "review", "p1", "--allow-unknown-author");
    expect(capped.code).toBe(1);
    expect(errCode(capped)).toBe("PLAN_REVIEW_ROUNDS_EXCEEDED");

    const pending = JSON.parse((await cli(capCtx, "pending", "--json")).out) as { items: { kind: string; id: string; summary: string }[] };
    expect(pending.items.find((i) => i.kind === "plan" && i.id === "p1")?.summary).toContain("review cap reached");
  });

  test("AC-5: REVIEW_TIMEOUT does not count toward max_rounds", async () => {
    const ctx = mkCtx({ model: "github-copilot/o3" });
    const firstTimeoutThenFailCmd = `if [ -f {root}/switch-to-fail ]; then cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"},{"id":"PR-8","score":1,"citation":"x"}],"findings":[{"id":"F-1","severity":"blocker","text":"still failing"}]}\nJSON\nelse sleep 2; fi`;
    const timeoutDraft = writeDraft(ctx.root, firstTimeoutThenFailCmd);
    const timeoutRaw = Bun.YAML.parse(readFileSync(timeoutDraft, "utf8")) as Record<string, unknown>;
    timeoutRaw.budgets = { wall_sec: 1 };
    (timeoutRaw.plan_review as Record<string, unknown>).max_rounds = 2;
    writeFileSync(timeoutDraft, Bun.YAML.stringify(timeoutRaw));

    expect((await cli(ctx, "init", "--from", timeoutDraft)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);

    const timedOut = JSON.parse((await cli(ctx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; error_code: string };
    expect(timedOut.verdict).toBe("fail");
    expect(timedOut.error_code).toBe("REVIEW_TIMEOUT");

    writeFileSync(join(ctx.root, "switch-to-fail"), "1\n");
    expect((JSON.parse((await cli(ctx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string }).verdict).toBe("fail");
    expect((JSON.parse((await cli(ctx, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string }).verdict).toBe("fail");
    const capped = await cli(ctx, "plan", "review", "p1", "--allow-unknown-author");
    expect(capped.code).toBe(1);
    expect(errCode(capped)).toBe("PLAN_REVIEW_ROUNDS_EXCEEDED");
  });

  test("AC-20: doctor names configured lens ids and apply preview shows lens-standard diff", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
    writeFileSync(join(ctx.root, "plan-review", "software-a.yaml"), "criteria:\n  - id: SW-1\n    criterion: software check a\n");
    writeFileSync(join(ctx.root, "plan-review", "software-b.yaml"), "criteria:\n  - id: SW-1\n    criterion: software check b\n");

    const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"readiness/PR-1","score":1,"citation":"x"},{"id":"readiness/PR-2","score":1,"citation":"x"},{"id":"readiness/PR-3","score":1,"citation":"x"},{"id":"readiness/PR-4","score":1,"citation":"x"},{"id":"readiness/PR-5","score":1,"citation":"x"},{"id":"readiness/PR-6","score":1,"citation":"x"},{"id":"readiness/PR-7","score":1,"citation":"x"},{"id":"readiness/PR-8","score":1,"citation":"x"},{"id":"software/SW-1","score":1,"citation":"x"}],"findings":[]}\nJSON`;
    const draftA = writeDraft(ctx.root, cmd);
    const rawA = Bun.YAML.parse(readFileSync(draftA, "utf8")) as Record<string, unknown>;
    (rawA.plan_review as Record<string, unknown>).lenses = [
      { id: "readiness", standard: "builtin:readiness" },
      { id: "software", standard: "plan-review/software-a.yaml" },
    ];
    writeFileSync(draftA, Bun.YAML.stringify(rawA));
    expect((await cli(ctx, "init", "--from", draftA)).code).toBe(0);

    const doctor = await cli(ctx, "doctor");
    expect(doctor.out).toContain("PLAN_REVIEW_LENSES");
    expect(doctor.out).toContain("readiness, software");

    const draftB = writeDraft(ctx.root, cmd);
    const rawB = Bun.YAML.parse(readFileSync(draftB, "utf8")) as Record<string, unknown>;
    (rawB.plan_review as Record<string, unknown>).lenses = [
      { id: "readiness", standard: "builtin:readiness" },
      { id: "software", standard: "plan-review/software-b.yaml" },
    ];
    writeFileSync(draftB, Bun.YAML.stringify(rawB));
    const preview = JSON.parse((await cli(ctx, "apply", draftB)).out) as { changes: { plan_review?: { from: unknown; to: unknown } } };
    expect(preview.changes.plan_review).toBeDefined();
    expect(JSON.stringify(preview.changes.plan_review)).toContain("software-a.yaml");
    expect(JSON.stringify(preview.changes.plan_review)).toContain("software-b.yaml");
  });

  test("AC-24: empty criteria list in lens file is CONFIG_INVALID naming file", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
    writeFileSync(join(ctx.root, "plan-review", "empty.yaml"), "criteria: []\n");
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "x", standard: "plan-review/empty.yaml" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));

    const res = await cli(ctx, "validate", draftPath);
    expect(errCode(res)).toBe("CONFIG_INVALID");
    expect(errMessage(res)).toContain("plan-review/empty.yaml");
  });

  test("AC-24: missing criterion text is CONFIG_INVALID naming file and id", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
    writeFileSync(join(ctx.root, "plan-review", "missing-text.yaml"), "criteria:\n  - id: X1\n");
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "x", standard: "plan-review/missing-text.yaml" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));

    const res = await cli(ctx, "validate", draftPath);
    expect(errCode(res)).toBe("CONFIG_INVALID");
    expect(errMessage(res)).toContain("plan-review/missing-text.yaml");
    expect(errMessage(res)).toContain("X1");
  });

  test("AC-24: invalid criterion id is CONFIG_INVALID naming file and id", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
    writeFileSync(join(ctx.root, "plan-review", "bad-id.yaml"), "criteria:\n  - id: bad id\n    criterion: x\n");
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "x", standard: "plan-review/bad-id.yaml" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));

    const res = await cli(ctx, "validate", draftPath);
    expect(errCode(res)).toBe("CONFIG_INVALID");
    expect(errMessage(res)).toContain("plan-review/bad-id.yaml");
    expect(errMessage(res)).toContain("bad id");
  });

  test("AC-24: duplicate criterion id is CONFIG_INVALID naming file and id", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "plan-review"), { recursive: true });
    writeFileSync(join(ctx.root, "plan-review", "dup-id.yaml"), "criteria:\n  - id: DUP\n    criterion: one\n  - id: DUP\n    criterion: two\n");
    const draftPath = writeDraft(ctx.root, `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [{ id: "x", standard: "plan-review/dup-id.yaml" }];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));

    const res = await cli(ctx, "validate", draftPath);
    expect(errCode(res)).toBe("CONFIG_INVALID");
    expect(errMessage(res)).toContain("plan-review/dup-id.yaml");
    expect(errMessage(res)).toContain("DUP");
  });

  test("AC-24: duplicate lens ids are CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[],"findings":[]}\nJSON`;
    const draftPath = writeDraft(ctx.root, cmd);
    const raw = Bun.YAML.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
    (raw.plan_review as Record<string, unknown>).lenses = [
      { id: "dup", standard: "builtin:readiness" },
      { id: "dup", standard: "builtin:readiness" },
    ];
    writeFileSync(draftPath, Bun.YAML.stringify(raw));
    expect(errCode(await cli(ctx, "validate", draftPath))).toBe("CONFIG_INVALID");
  });

  test("watch planning row shows in review/review failed/reviewed labels", () => {
    const cfg = validateConfig({
      name: "watch-review",
      approval: "chat",
      roles: [{ id: "planner", stage: "PLAN" }, { id: "engineer", stage: "PRODUCE" }, { id: "reviewer", stage: "VERIFY" }, { id: "releaser", stage: "RELEASE" }],
      checks: [{ id: "ok", kind: "script", command: "true", timeout_sec: 5 }],
      adapters: { "plan-agent": { mode: "run", worker_cmd: "true" } },
      plan_review: { adapter: "plan-agent", required: true },
      tiers: { rules: [] },
      release: { command: "true" },
    }).config!;

    const reviewFailSha = "b".repeat(64);
    const reviewPassSha = "c".repeat(64);
    const events: Envelope[] = [
      env(1, "plan_added", { plan_id: "p-in-review", plan_sha256: "a".repeat(64), plan_body: "id: p-in-review\n" }),
      env(2, "plan_added", { plan_id: "p-review-fail", plan_sha256: reviewFailSha, plan_body: "id: p-review-fail\n" }),
      env(3, "plan_reviewed", { plan_id: "p-review-fail", reviewed_sha256: reviewFailSha, review_verdict: "fail", reviewer_model: "model-y", blocker_count: 1, note_count: 0 }),
      env(4, "plan_added", { plan_id: "p-reviewed", plan_sha256: reviewPassSha, plan_body: "id: p-reviewed\n" }),
      env(5, "plan_reviewed", { plan_id: "p-reviewed", reviewed_sha256: reviewPassSha, review_verdict: "pass", reviewer_model: "model-z", blocker_count: 0, note_count: 1 }),
    ];

    const view = buildView(cfg, events);
    const byPlan = new Map(view.pipeline.planning.map((row) => [row.plan_id, row.state_label]));
    expect(byPlan.get("p-in-review")).toBe("In review");
    expect(byPlan.get("p-review-fail")).toBe("Review failed");
    expect(byPlan.get("p-reviewed")).toBe("Waiting for you");
    expect(view.gates.find((g) => g.id === "approve_plan")?.waiting).toEqual(["p-reviewed"]);
  });
});
