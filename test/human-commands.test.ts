import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../src/commands/registry";
import { readEvents } from "../src/events";
import { sha256 } from "../src/hash";
import { replay } from "../src/replay";
import { cli, confirmFor, draft, env, errCode, mkCtx, writePlan } from "./helpers";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

async function factory(approval: "chat" | "tty", releaseCommand = ""): Promise<ReturnType<typeof mkCtx>> {
  const ctx = mkCtx();
  const r = await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.approval = approval;
    d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "FOUNDER" }] };
    if (releaseCommand) d.release = { command: releaseCommand };
  }));
  expect(r.code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  return ctx;
}

async function approvePlan(ctx: ReturnType<typeof mkCtx>): Promise<void> {
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
}

async function approvePlanTty(ctx: ReturnType<typeof mkCtx>): Promise<void> {
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
}

async function submitAttempt(ctx: ReturnType<typeof mkCtx>, pass: boolean): Promise<{ run: string; taskId: string }> {
  const next = await cli(ctx, "next", "--role", "engineer", "--json");
  expect(next.code).toBe(0);
  const { run_id: run, task } = JSON.parse(next.out) as { run_id: string; task: string };
  const dir = join(ctx.root, ".factory/artifacts", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: pass ? 1 : 0, failed: pass ? 0 : 1 }));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
  const attempt = Number(run.split("-a").at(-1) ?? "1");
  const result: Record<string, unknown> = {
    summary: pass ? "ok" : "fail",
    artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`, `.factory/artifacts/${run}/pr.json`],
  };
  if (attempt > 1 && !pass) {
    result.responses = [
      { id: "L1:tests-pass", action: "FIX", note: "fixed check" },
      { id: "L2:R1", action: "FIX", note: "fixed rubric issue" },
    ];
  }
  writeFileSync(join(ctx.root, ".factory/runs", run, "result.json"), JSON.stringify(result));
  expect((await cli(ctx, "submit", run)).code).toBe(0);

  const verdict = join(ctx.root, `verdict-${run}.json`);
  writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: pass ? 1 : 0, citation: "test/a.test.ts" }] }));
  expect((await cli(ctx, "verify", run, "--verdict", verdict)).code).toBe(0);
  return { run, taskId: task };
}

describe("self-40 unblock + pending blocked", () => {
  test("pending lists blocked tasks and unblock(chat) returns blocked task to verified_pass", async () => {
    const ctx = await factory("chat", "bun -e \"process.exit(23)\"");
    await approvePlan(ctx);
    const { run, taskId } = await submitAttempt(ctx, true);

    const relConfirm = await confirmFor(ctx, "release", run);
    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", relConfirm))).toBe("RELEASE_HOOK_FAILED");

    const blockedItem = (JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; summary: string; confirm: string; command: string }> }).items
      .find((i) => i.kind === "blocked" && i.id === taskId);
    expect(blockedItem).toBeDefined();
    expect(blockedItem?.summary).toContain("status blocked");
    expect(blockedItem?.summary).toContain("last_error RELEASE_HOOK_FAILED");
    expect(blockedItem?.confirm).toBe(sha256(`${taskId}\nblocked\n1\nRELEASE_HOOK_FAILED`).slice(0, 8));

    expect((await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "human says retry release", "--confirm", blockedItem!.confirm)).code).toBe(0);
    const b = replay(readEvents(ctx));
    expect(b.tasks[taskId]?.status).toBe("verified_pass");
    const ev = readEvents(ctx).filter((e) => e.event === "unblocked").at(-1);
    expect(ev?.approved_via).toBe("chat");
    expect(ev?.quote).toBe("human says retry release");
    expect(ev?.quote_sha256).toBe(sha256("human says retry release"));
    expect(ev?.challenge_sha256).toBeNull();
  });

  test("unblock(chat) requires confirm and rejects stale tokens", async () => {
    const ctx = await factory("chat", "bun -e \"process.exit(23)\"");
    await approvePlan(ctx);
    const { run, taskId } = await submitAttempt(ctx, true);
    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "release", run)))).toBe("RELEASE_HOOK_FAILED");

    expect(errCode(await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "retry"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(errCode(await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "retry", "--confirm", "deadbeef"))).toBe("APPROVAL_STALE");
  });

  test("blocked_human unblock resets attempt_base (fresh budget) and reclaims the same task", async () => {
    const ctx = await factory("chat");
    await approvePlan(ctx);
    const a1 = await submitAttempt(ctx, false);
    expect(replay(readEvents(ctx)).tasks[a1.taskId]?.status).toBe("queued");
    await submitAttempt(ctx, false);
    expect(replay(readEvents(ctx)).tasks[a1.taskId]?.status).toBe("blocked_human");

    const token = await confirmFor(ctx, "blocked", a1.taskId);
    expect((await cli(ctx, "unblock", a1.taskId, "--by-chat", "--quote", "ok retry", "--confirm", token)).code).toBe(0);
    const afterUnblock = replay(readEvents(ctx)).tasks[a1.taskId]!;
    expect(afterUnblock.status).toBe("queued");
    expect(afterUnblock.attempt_base).toBe(afterUnblock.attempt);

    const next = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(next.code).toBe(0);
    expect((JSON.parse(next.out) as { task: string }).task).toBe(a1.taskId);
  });

  test("legacy blocked_founder still pending and unblockable", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draft(ctx, (d) => (d.approval = "chat")))).code).toBe(0);

    writeFileSync(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "plan_added", { plan_id: "p1", tier: "FOUNDER" }),
      env(2, "plan_approved", { plan_id: "p1", tier: "FOUNDER" }),
      env(3, "task_queued", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", status: "queued", tier: "FOUNDER" }),
      env(4, "claimed", { plan_id: "p1", task_id: "p1.build", run_id: "p1.build-a1", lineage_id: "p1.build", role: "engineer", status: "claimed", tier: "FOUNDER", attempt: 1 }),
      env(5, "blocked_founder", { plan_id: "p1", task_id: "p1.build", run_id: "p1.build-a1", lineage_id: "p1.build", role: "engineer", status: "blocked_founder", tier: "FOUNDER", attempt: 1, error_code: "REVIEW_FAILED_TWICE" }),
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; confirm: string }> };
    const item = pending.items.find((i) => i.kind === "blocked" && i.id === "p1.build");
    expect(item).toBeDefined();

    expect((await cli(ctx, "unblock", "p1.build", "--by-chat", "--quote", "yes", "--confirm", item!.confirm)).code).toBe(0);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("queued");
  });

  test("unblock can return blocked release tasks to verified_pass, then release succeeds", async () => {
    const ctx = await factory("chat", "bun -e \"const fs=require('fs'); const p='.factory/release-ok'; if (fs.existsSync(p)) process.exit(0); fs.writeFileSync(p,'1'); process.exit(23);\"");
    await approvePlan(ctx);
    const { run, taskId } = await submitAttempt(ctx, true);

    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "release", run)))).toBe("RELEASE_HOOK_FAILED");
    expect((await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "retry release", "--confirm", await confirmFor(ctx, "blocked", taskId))).code).toBe(0);
    expect(replay(readEvents(ctx)).tasks[taskId]?.status).toBe("verified_pass");

    expect((await cli(ctx, "release", run, "--by-chat", "--quote", "yes ship", "--confirm", await confirmFor(ctx, "release", run))).code).toBe(0);
    expect(replay(readEvents(ctx)).tasks[taskId]?.status).toBe("released");
  });

  test("unblock is INVALID_STATE for tasks that exist but are not blocked", async () => {
    const ctx = await factory("chat");
    await approvePlan(ctx);
    const next = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(next.code).toBe(0);
    const taskId = (JSON.parse(next.out) as { task: string }).task;
    expect(errCode(await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "yes", "--confirm", "abcd1234"))).toBe("INVALID_STATE");
  });

  test("unblock tty path records a challenge hash", async () => {
    const ctx = await factory("tty", "bun -e \"process.exit(23)\"");
    await approvePlanTty(ctx);
    const { run, taskId } = await submitAttempt(ctx, true);
    expect(errCode(await cli(ctx, "release", run))).toBe("RELEASE_HOOK_FAILED");

    expect((await cli(ctx, "unblock", taskId, "--confirm", await confirmFor(ctx, "blocked", taskId))).code).toBe(0);
    const ev = readEvents(ctx).filter((e) => e.event === "unblocked").at(-1)!;
    expect(ev.approved_via).toBe("tty");
    expect(ev.challenge_sha256).toBeString();
    expect(ev.quote).toBe("typed terminal challenge");
  });

  test("unblock is refused from worker/check environments", async () => {
    const ctx = await factory("chat", "bun -e \"process.exit(23)\"");
    await approvePlan(ctx);
    const { run, taskId } = await submitAttempt(ctx, true);
    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "release", run)))).toBe("RELEASE_HOOK_FAILED");

    process.env.EFK_RUN_ID = "worker-run";
    try {
      expect(errCode(await cli(ctx, "unblock", taskId, "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "blocked", taskId)))).toBe("APPROVAL_FROM_WORKER");
      expect(errCode(await cli(ctx, "unblock", taskId, "--confirm", await confirmFor(ctx, "blocked", taskId)))).toBe("APPROVAL_FROM_WORKER");
    } finally {
      delete process.env.EFK_RUN_ID;
    }
  });
});

describe("self-40 unlock --by-chat", () => {
  test("records approved_via/quote/quote_sha256 on LOCK_FORCED", async () => {
    const ctx = await factory("chat");
    const lockPath = join(ctx.root, ".factory", "lock");
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: "other-host", started_at: new Date().toISOString() }));

    const r = await cli(ctx, "unlock", "--force", "--by-chat", "--quote", "yes unlock now");
    expect(r.code).toBe(0);
    const ev = readEvents(ctx).filter((e) => e.event === "LOCK_FORCED").at(-1)!;
    expect(ev.approved_via).toBe("chat");
    expect(ev.quote).toBe("yes unlock now");
    expect(ev.quote_sha256).toBe(sha256("yes unlock now"));
  });

  test("--by-chat on unlock is refused under approval: tty", async () => {
    const ctx = await factory("tty");
    expect(errCode(await cli(ctx, "unlock", "--force", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CHAT_DISABLED");
  });
});

describe("self-40 human command registry", () => {
  test("human commands are tagged and have chat flags; CLI accepts those flags", async () => {
    const human = COMMANDS.filter((c) => c.human).map((c) => `${c.verb} ${c.args}`.trim()).sort();
    expect(human).toEqual([
      "apply [draft]",
      "approve <plan>",
      "cancel <task_id>",
      "daemon resume <role|all|budget>",
      "lessons approve <role>/<id>",
      "lessons revert <role>/<id>",
      "reject <plan_id|run_id>",
      "release <run>",
      "roles approve <id>",
      "unblock <task_id>",
      "unlock --force",
      "workflows approve <id>",
    ]);

    for (const c of COMMANDS.filter((x) => x.human)) {
      expect(c.flags).toContain("--by-chat");
      expect(c.flags).toContain("--quote <text>");
    }

    const ctx = await factory("chat");
    expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(errCode(await cli(ctx, "daemon", "resume", "all", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(errCode(await cli(ctx, "release", "missing-run", "--by-chat", "--quote", "yes", "--confirm", "abcd1234"))).toBe("RUN_NOT_FOUND");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(errCode(await cli(ctx, "unblock", "missing.task", "--by-chat", "--quote", "yes", "--confirm", "abcd1234"))).toBe("INVALID_STATE");
    expect((await cli(ctx, "unlock", "--force", "--by-chat", "--quote", "yes")).code).toBe(0);
  });
});
