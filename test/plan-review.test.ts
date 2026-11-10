import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, env, errCode, mkCtx } from "./helpers";
import { readEvents, type Envelope } from "../src/events";
import { replay } from "../src/replay";
import { sha256 } from "../src/hash";
import { buildView } from "../src/watch/model";
import { validateConfig } from "../src/config";

type Obj = Record<string, unknown>;

function writeDraft(ctxRoot: string, workerCmd: string, model = "github-copilot/claude-sonnet-5.5"): string {
  const draft: Obj = {
    name: "review-factory",
    approval: "chat",
    index: "# R",
    roles: [
      { id: "planner", stage: "PLAN", adapter: "plan-agent", env_allow: ["PATH"] },
      { id: "engineer", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ],
    checks: [{ id: "ok", kind: "script", command: "true", timeout_sec: 5 }],
    adapters: {
      "plan-agent": { mode: "run", model, worker_cmd: workerCmd },
    },
    plan_review: { adapter: "plan-agent", required: true },
    tiers: { rules: [] },
    release: { command: "true" },
  };
  const p = join(ctxRoot, "draft.yaml");
  writeFileSync(p, Bun.YAML.stringify(draft));
  return p;
}

function writePlan(ctxRoot: string): string {
  const p = join(ctxRoot, "plan.yaml");
  writeFileSync(p, "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: x\n    checks: [ok]\n    rubric:\n      - { id: R1, criterion: done }\n");
  return p;
}

describe("plan review", () => {
  test("plan add records author_model from env and plan review gates approve/pending", async () => {
    const ctx = mkCtx({ model: null });
    process.env.PI_MODEL = "github-copilot/gpt-5.3-codex";
    try {
      const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"}],"findings":[{"severity":"note","text":"tighten acceptance wording"}]}\nJSON`;
      expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd))).code).toBe(0);
      expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);

      const added = readEvents(ctx).find((e) => e.event === "plan_added" && e.plan_id === "p1");
      expect(added?.author_model).toBe("github-copilot/gpt-5.3-codex");

      expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", "deadbeef"))).toBe("PLAN_NOT_REVIEWED");
      const pendingBefore = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
      expect(pendingBefore.items.find((i) => i.kind === "plan" && i.id === "p1")).toBeUndefined();

      const review = JSON.parse((await cli(ctx, "plan", "review", "p1")).out) as { verdict: string; review_path: string; notes: number; reviewer_model: string };
      expect(review.verdict).toBe("pass");
      expect(review.notes).toBe(1);
      expect(review.reviewer_model).toBe("github-copilot/claude-sonnet-5.5");
      const reviewBytes = readFileSync(review.review_path, "utf8");

      const pendingAfter = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string; summary: string; confirm: string; command: string }[] };
      const planItem = pendingAfter.items.find((i) => i.kind === "plan" && i.id === "p1");
      expect(planItem?.summary).toContain("reviewed by github-copilot/claude-sonnet-5.5; 1 notes");
      const body = replay(readEvents(ctx)).plans.p1!.plan_body!;
      expect(planItem?.confirm).toBe(sha256(`${body}\n${reviewBytes}`).slice(0, 8));
      expect(planItem?.command).toContain(`--confirm ${planItem?.confirm}`);

    } finally {
      delete process.env.PI_MODEL;
    }
  });

  test("same-family and unknown-model independence checks", async () => {
    const ctx = mkCtx({ model: "github-copilot/gpt-4.1" });
    const cmd = `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"}],"findings":[]}\nJSON`;
    expect((await cli(ctx, "init", "--from", writeDraft(ctx.root, cmd, "github-copilot/gpt-5.3-codex"))).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx.root))).code).toBe(0);
    const same = await cli(ctx, "plan", "review", "p1");
    expect(same.code).toBe(1);
    expect(errCode(same)).toBe("PLAN_REVIEW_NOT_INDEPENDENT");

    const prevPi = process.env.PI_MODEL;
    const prevEfk = process.env.EFK_MODEL;
    delete process.env.PI_MODEL;
    delete process.env.EFK_MODEL;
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
    if (prevPi === undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL = prevPi;
    if (prevEfk === undefined) delete process.env.EFK_MODEL; else process.env.EFK_MODEL = prevEfk;
  });

  test("invalid review output and timeout emit fail verdicts", async () => {
    const invalid = mkCtx();
    expect((await cli(invalid, "init", "--from", writeDraft(invalid.root, "echo nope"))).code).toBe(0);
    expect((await cli(invalid, "plan", "add", writePlan(invalid.root))).code).toBe(0);
    const bad = JSON.parse((await cli(invalid, "plan", "review", "p1", "--allow-unknown-author")).out) as { verdict: string; error_code: string };
    expect(bad.verdict).toBe("fail");
    expect(bad.error_code).toBe("REVIEW_INVALID");

    const timeout = mkCtx();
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
