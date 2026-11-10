import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { sha256 } from "../src/hash";
import type { Ctx } from "../src/ctx";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

const ROLES = [
  { id: "tech-lead", stage: "PLAN" },
  { id: "engineer", stage: "PRODUCE" },
  { id: "reviewer", stage: "VERIFY" },
  { id: "releaser", stage: "RELEASE" },
];

async function factory(approval: "chat" | "tty"): Promise<Ctx> {
  const ctx = mkCtx(approval === "chat" ? { prompter: fakePrompter(() => "", false) } : {});
  const r = await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.approval = approval;
    d.roles = ROLES;
    d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
  }));
  expect(r.code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  return ctx;
}

async function approvePlanByChat(ctx: Ctx): Promise<void> {
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
}

async function verifiedRun(ctx: Ctx): Promise<string> {
  const { run_id } = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const dir = join(ctx.root, ".factory/artifacts", run_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: 3, failed: 0 }));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
  writeFileSync(join(ctx.root, ".factory/runs", run_id, "result.json"), JSON.stringify({
    summary: "done",
    artifacts: [`.factory/artifacts/${run_id}/test-report.json`, `.factory/artifacts/${run_id}/patch.diff`, `.factory/artifacts/${run_id}/pr.json`],
  }));
  expect((await cli(ctx, "submit", run_id)).code).toBe(0);
  const verdict = join(ctx.root, "verdict.json");
  writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "test/a.test.ts" }] }));
  expect((await cli(ctx, "verify", run_id, "--verdict", verdict)).code).toBe(0);
  return run_id;
}

describe("efk reject", () => {
  test("USAGE on missing or empty --reason", async () => {
    const ctx = await factory("chat");
    const confirm = await confirmFor(ctx, "plan", "p1");
    const r1 = await cli(ctx, "reject", "p1", "--by-chat", "--quote", "no", "--confirm", confirm);
    expect(errCode(r1)).toBe("USAGE");
    const r2 = await cli(ctx, "reject", "p1", "--reason", "   ", "--by-chat", "--quote", "no", "--confirm", confirm);
    expect(errCode(r2)).toBe("USAGE");
  });

  test("RUN_NOT_FOUND when target id is neither a plan nor a run", async () => {
    const ctx = await factory("chat");
    const r = await cli(ctx, "reject", "non-existent-id", "--reason", "bad", "--by-chat", "--quote", "no", "--confirm", "12345678");
    expect(errCode(r)).toBe("RUN_NOT_FOUND");
    expect(r.err).toContain("no plan or run non-existent-id");
  });

  test("plan rejection records plan_rejected, stays unapproved, hides from pending until sha changes", async () => {
    const ctx = await factory("chat");
    const confirm = await confirmFor(ctx, "plan", "p1");
    const rej = await cli(ctx, "reject", "p1", "--reason", "scope is too broad sk-abcdef0123456789a", "--by-chat", "--quote", "no thanks", "--confirm", confirm);
    expect(rej.code).toBe(0);

    const events = readEvents(ctx);
    const rejEvent = events.find((e) => e.event === "plan_rejected");
    expect(rejEvent).toBeDefined();
    expect(rejEvent?.plan_id).toBe("p1");
    expect(rejEvent?.reason).toContain("[REDACTED]"); // scrubbed
    expect(rejEvent?.approved_via).toBe("chat");
    expect(rejEvent?.quote_sha256).toBe(sha256("no thanks"));

    const board = replay(events);
    expect(board.plans.p1?.approved_at).toBeNull();
    expect(board.plans.p1?.rejected_sha256).toBe(board.plans.p1?.latest_sha256);

    // efk pending hides rejected plan
    const p1Pending = (JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: any[] }).items;
    expect(p1Pending.find((i) => i.id === "p1")).toBeUndefined();

    // Revising the plan makes it visible in pending again
    const planFile = join(ctx.root, "revised-plan.yaml");
    const planContent = readFileSync(join(ctx.root, ".factory/plans/p1.yaml"), "utf8");
    writeFileSync(planFile, `${planContent}\n# revision comment\n`);
    expect((await cli(ctx, "plan", "add", planFile)).code).toBe(0);

    const p1PendingAgain = (JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: any[] }).items;
    expect(p1PendingAgain.find((i) => i.id === "p1")).toBeDefined();
  });

  test("release rejection records release_rejected, requeues task, attempt 2 capsule includes rejection reason", async () => {
    const ctx = await factory("chat");
    await approvePlanByChat(ctx);
    const run = await verifiedRun(ctx);

    const confirm = await confirmFor(ctx, "release", run);
    const rej = await cli(ctx, "reject", run, "--reason", "needs better assertions", "--by-chat", "--quote", "not ready", "--confirm", confirm);
    expect(rej.code).toBe(0);

    const events = readEvents(ctx);
    const rejEvent = events.find((e) => e.event === "release_rejected");
    expect(rejEvent).toBeDefined();
    expect(rejEvent?.run_id).toBe(run);
    expect(rejEvent?.reason).toBe("needs better assertions");

    const board = replay(events);
    expect(board.tasks["p1.build"]?.status).toBe("queued");

    // Pull attempt 2
    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(nextRes.code).toBe(0);
    const { capsule } = JSON.parse(nextRes.out) as { capsule: string };
    const capContent = readFileSync(join(ctx.root, capsule), "utf8");
    expect(capContent).toContain(`## Previous attempt (${run})`);
    expect(capContent).toContain("- human rejected: needs better assertions");
  });

  test("release rejection on attempt 2 transitions to blocked_human", async () => {
    const ctx = await factory("chat");
    await approvePlanByChat(ctx);
    const run1 = await verifiedRun(ctx);

    // Reject attempt 1
    const confirm1 = await confirmFor(ctx, "release", run1);
    expect((await cli(ctx, "reject", run1, "--reason", "try again", "--by-chat", "--quote", "no", "--confirm", confirm1)).code).toBe(0);

    // Build and verify attempt 2
    const { run_id: run2 } = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    const dir = join(ctx.root, ".factory/artifacts", run2);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: 3, failed: 0 }));
    writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
    writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 8, branch: "efk/y", head_sha: "b".repeat(40) }));
    writeFileSync(join(ctx.root, ".factory/runs", run2, "result.json"), JSON.stringify({
      summary: "done attempt 2",
      artifacts: [`.factory/artifacts/${run2}/test-report.json`, `.factory/artifacts/${run2}/patch.diff`, `.factory/artifacts/${run2}/pr.json`],
    }));
    expect((await cli(ctx, "submit", run2)).code).toBe(0);
    const verdict = join(ctx.root, "verdict2.json");
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "test/b.test.ts" }] }));
    expect((await cli(ctx, "verify", run2, "--verdict", verdict)).code).toBe(0);

    // Reject attempt 2
    const confirm2 = await confirmFor(ctx, "release", run2);
    expect((await cli(ctx, "reject", run2, "--reason", "still bad", "--by-chat", "--quote", "rejected again", "--confirm", confirm2)).code).toBe(0);

    const board = replay(readEvents(ctx));
    expect(board.tasks["p1.build"]?.status).toBe("blocked_human");
  });

  test("pending items gain reject_command and formatPending prints it", async () => {
    const ctx = await factory("chat");
    const items = (JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: any[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0].reject_command).toBe(`efk reject p1 --by-chat --quote "<human's exact words>" --confirm ${items[0].confirm}`);

    const text = (await cli(ctx, "pending")).out;
    expect(text).toContain(`$ efk approve p1 --by-chat --quote "<human's exact words>" --confirm ${items[0].confirm}`);
    expect(text).toContain(`$ efk reject p1 --by-chat --quote "<human's exact words>" --confirm ${items[0].confirm}`);
  });

  test("efk improve with rejections only generates proposal with Human rejections and rubric", async () => {
    const ctx = await factory("chat");
    const confirm = await confirmFor(ctx, "plan", "p1");
    expect((await cli(ctx, "reject", "p1", "--reason", "not needed right now", "--by-chat", "--quote", "no", "--confirm", confirm)).code).toBe(0);

    const imp = await cli(ctx, "improve");
    expect(imp.code).toBe(0);
    const out = JSON.parse(imp.out) as { proposal: string | null };
    expect(typeof out.proposal).toBe("string");
    const yaml = readFileSync(join(ctx.root, out.proposal as string), "utf8");
    expect(yaml).toContain("## Human rejections");
    expect(yaml).toContain("- p1: not needed right now");
    expect(yaml).toContain("p1: rejection reason addressed in workflow intent, role prompt or rubric; cited file:line");
  });

  test("reject in tty mode uses typed challenge", async () => {
    const ctx = await factory("tty");
    const echoPhrase = (prompt: string) => /phrase to confirm: (.*)\n/.exec(prompt)?.[1] ?? "";
    const ttyCtx = { ...ctx, prompter: fakePrompter(echoPhrase) };
    const confirm = await confirmFor(ctx, "plan", "p1");

    const r = await cli(ttyCtx, "reject", "p1", "--reason", "tty reject test", "--confirm", confirm);
    expect(r.code).toBe(0);

    const events = readEvents(ctx);
    const rejEvent = events.find((e) => e.event === "plan_rejected");
    expect(rejEvent?.approved_via).toBe("tty");
    expect(rejEvent?.challenge_sha256).toBeDefined();
  });
});
