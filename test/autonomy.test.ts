import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";

type InitOpts = { allowAutonomy?: boolean; releaseCommand?: string };

async function initFactory(ctx: ReturnType<typeof mkCtx>, opts: InitOpts = {}): Promise<void> {
  const draftPath = draft(ctx, (d) => {
    d.approval = "chat";
    d.checks = [{ id: "ok-check", kind: "script", command: "true", timeout_sec: 20 }];
    if (opts.allowAutonomy !== undefined) d.autonomy = { allow: opts.allowAutonomy };
    if (opts.releaseCommand !== undefined) d.release = { command: opts.releaseCommand };
  });
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
}

async function addFounderPlan(ctx: ReturnType<typeof mkCtx>, id = "p1"): Promise<string> {
  const planFile = writePlan(ctx, `${id}.yaml`, (s) =>
    s
      .replace("id: p1", `id: ${id}`)
      .replace("tier: AUTO", "tier: FOUNDER")
      .replace("checks: [tests-pass]", "checks: [ok-check]"),
  );
  const res = await cli(ctx, "plan", "add", planFile);
  expect(res.code).toBe(0);
  return (JSON.parse(res.out) as { plan_id: string }).plan_id;
}

async function approveByChat(ctx: ReturnType<typeof mkCtx>, planId: string, autonomous = false): Promise<void> {
  const token = await confirmFor(ctx, "plan", planId);
  const args = ["approve", planId, "--by-chat", "--quote", "yes", "--confirm", token];
  if (autonomous) args.splice(2, 0, "--autonomous");
  expect((await cli(ctx, ...args)).code).toBe(0);
}

async function createVerifiedPassRun(ctx: ReturnType<typeof mkCtx>): Promise<string> {
  const next = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const run = next.run_id;
  mkdirSync(join(ctx.root, ".factory", "artifacts", run), { recursive: true });
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify({ summary: "ok", artifacts: [] }));
  expect((await cli(ctx, "submit", run)).code).toBe(0);
  const verdict = join(ctx.root, `${run}-verdict.json`);
  writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
  expect((await cli(ctx, "verify", run, "--verdict", verdict)).code).toBe(0);
  return run;
}

beforeEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

afterEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

describe("self-81 autonomy", () => {
  test("AC-1: approve --autonomous fails with AUTONOMY_NOT_ALLOWED when autonomy config is absent and emits no plan_approved", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const planId = await addFounderPlan(ctx);
    const token = await confirmFor(ctx, "plan", planId);
    expect(errCode(await cli(ctx, "approve", planId, "--autonomous", "--by-chat", "--quote", "yes", "--confirm", token))).toBe("AUTONOMY_NOT_ALLOWED");
    expect(readEvents(ctx).filter((e) => e.event === "plan_approved")).toHaveLength(0);
  });

  test("AC-2: approve --autonomous sets plan autonomous true and a later approve without flag resets it false", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true });
    const planId = await addFounderPlan(ctx);

    await approveByChat(ctx, planId, true);
    let board = replay(readEvents(ctx));
    expect(board.plans[planId]?.autonomous).toBe(true);
    let approved = readEvents(ctx).filter((e) => e.event === "plan_approved").at(-1);
    expect(approved?.autonomous).toBe(true);

    const planPath = join(ctx.root, `${planId}.yaml`);
    writeFileSync(planPath, readFileSync(planPath, "utf8").replace("Implement the change", "Implement the changed task"));
    expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);

    await approveByChat(ctx, planId, false);
    board = replay(readEvents(ctx));
    expect(board.plans[planId]?.autonomous).toBe(false);
    approved = readEvents(ctx).filter((e) => e.event === "plan_approved").at(-1);
    expect(approved?.autonomous).toBe(false);
  });

  test("AC-3: daemon --once auto-releases verified_pass FOUNDER tasks for autonomous plans and records released_via autonomous", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true, releaseCommand: "true" });
    const planId = await addFounderPlan(ctx);
    await approveByChat(ctx, planId, true);
    const approval = readEvents(ctx).filter((e) => e.event === "plan_approved").at(-1)!;

    await createVerifiedPassRun(ctx);
    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);

    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("released");
    const released = readEvents(ctx).filter((e) => e.event === "released" && e.task_id === `${planId}.build`).at(-1);
    expect(released?.released_via).toBe("autonomous");
    expect(released?.quote_sha256).toBe(approval.quote_sha256);
  });

  test("AC-4: daemon does not auto-release non-autonomous FOUNDER verified_pass tasks and pending lists release", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true, releaseCommand: "true" });
    const planId = await addFounderPlan(ctx);
    await approveByChat(ctx, planId, false);
    const run = await createVerifiedPassRun(ctx);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("verified_pass");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    expect(pending.items.some((i) => i.kind === "release" && i.id === run)).toBe(true);
  });

  test("AC-5: daemon skips autonomous release when plan latest_sha256 differs from approved_sha256", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true, releaseCommand: "true" });
    const planId = await addFounderPlan(ctx);
    await approveByChat(ctx, planId, true);
    await createVerifiedPassRun(ctx);

    const planPath = join(ctx.root, `${planId}.yaml`);
    writeFileSync(planPath, readFileSync(planPath, "utf8").replace("Implement the change", "Implement a revised change"));
    expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    const board = replay(readEvents(ctx));
    expect(board.plans[planId]?.latest_sha256).not.toBe(board.plans[planId]?.approved_sha256);
    expect(board.tasks[`${planId}.build`]?.status).toBe("verified_pass");
  });

  test("AC-6: autonomy off revokes autonomous mode, is idempotent, and unknown plan returns PLAN_NOT_FOUND", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true, releaseCommand: "true" });
    const planId = await addFounderPlan(ctx);
    await approveByChat(ctx, planId, true);
    const run = await createVerifiedPassRun(ctx);

    expect((await cli(ctx, "autonomy", "off", planId, "--reason", "manual hold")).code).toBe(0);
    let board = replay(readEvents(ctx));
    expect(board.plans[planId]?.autonomous).toBe(false);
    expect(readEvents(ctx).filter((e) => e.event === "plan_autonomy_revoked" && e.plan_id === planId)).toHaveLength(1);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("verified_pass");
    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    expect(pending.items.some((i) => i.kind === "release" && i.id === run)).toBe(true);

    expect((await cli(ctx, "autonomy", "off", planId)).code).toBe(0);
    expect(errCode(await cli(ctx, "autonomy", "off", "missing-plan"))).toBe("PLAN_NOT_FOUND");
  });

  test("AC-7: autonomous daemon release with hook exit 12 requeues with MERGE_CONFLICT exactly like human release", async () => {
    const ctx = mkCtx();
    await initFactory(ctx, { allowAutonomy: true, releaseCommand: "exit 12" });
    const planId = await addFounderPlan(ctx);
    await approveByChat(ctx, planId, true);
    const approval = readEvents(ctx).filter((e) => e.event === "plan_approved").at(-1)!;
    await createVerifiedPassRun(ctx);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("queued");
    expect(board.tasks[`${planId}.build`]?.last_error).toBe("MERGE_CONFLICT");
    const requeued = readEvents(ctx).filter((e) => e.event === "requeued" && e.task_id === `${planId}.build`).at(-1);
    expect(requeued?.released_via).toBe("autonomous");
    expect(requeued?.quote_sha256).toBe(approval.quote_sha256);
  });

  test("AC-8: pending plan items include autonomous_command only when autonomy.allow is true", async () => {
    const yes = mkCtx();
    await initFactory(yes, { allowAutonomy: true });
    const yesPlan = await addFounderPlan(yes);
    const yesPending = JSON.parse((await cli(yes, "pending", "--json")).out) as {
      items: { kind: string; id: string; autonomous_command?: string }[];
    };
    const yesItem = yesPending.items.find((i) => i.kind === "plan" && i.id === yesPlan);
    expect(yesItem?.autonomous_command).toContain("--autonomous");

    const no = mkCtx();
    await initFactory(no, { allowAutonomy: false });
    const noPlan = await addFounderPlan(no);
    const noPending = JSON.parse((await cli(no, "pending", "--json")).out) as {
      items: { kind: string; id: string; autonomous_command?: string }[];
    };
    const noItem = noPending.items.find((i) => i.kind === "plan" && i.id === noPlan);
    expect(noItem?.autonomous_command).toBeUndefined();
  });

  test("AC-9: config autonomy.allow must be boolean and invalid values fail with CONFIG_INVALID", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx, (d) => {
      d.autonomy = { allow: "yes" };
    });
    expect(errCode(await cli(ctx, "init", "--from", draftPath))).toBe("CONFIG_INVALID");
  });
});
