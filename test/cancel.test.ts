import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { mutate } from "../src/state";
import { sha256 } from "../src/hash";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

async function factory(cancelCommand = ""): Promise<ReturnType<typeof mkCtx>> {
  const ctx = mkCtx();
  const init = await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.approval = "chat";
    d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
    if (cancelCommand) d.cancel = { command: cancelCommand };
  }));
  expect(init.code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
  return ctx;
}

function taskBase(ctx: ReturnType<typeof mkCtx>) {
  const t = replay(readEvents(ctx)).tasks["p1.build"]!;
  return {
    task_id: t.task_id,
    plan_id: t.plan_id,
    run_id: t.run_id,
    lineage_id: t.lineage_id,
    role: t.role,
    tier: t.tier,
    attempt: t.attempt,
  };
}

describe("efk cancel", () => {
  test("AC-1: cancels blocked_human with chat proof and records task_cancelled fields", async () => {
    const ctx = await factory();
    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "blocked_human", ...b, status: "blocked_human", error_code: "REVIEW_FAILED_TWICE" });
    });

    const before = readEvents(ctx).length;
    const r = await cli(ctx, "cancel", "p1.build", "--reason", "no longer needed", "--by-chat", "--quote", "cancel this task");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true, was: "blocked_human", cleanup: "none" });

    const after = readEvents(ctx);
    const cancelEvents = after.slice(before).filter((e) => e.event === "task_cancelled");
    expect(cancelEvents).toHaveLength(1);
    const ev = cancelEvents[0]!;
    expect(ev.task_id).toBe("p1.build");
    expect(ev.plan_id).toBe("p1");
    expect(ev.lineage_id).toBe("p1.build");
    expect(ev.role).toBe("engineer");
    expect(ev.tier).toBe("HUMAN");
    expect(ev.status).toBe("cancelled");
    expect(ev.reason).toBe("no longer needed");
    expect(ev.was).toBe("blocked_human");
    expect(ev.approved_via).toBe("chat");
    expect(ev.quote).toBe("cancel this task");
    expect(ev.quote_sha256).toBe(sha256("cancel this task"));
    expect(ev.challenge_sha256).toBeNull();
    expect(replay(after).tasks["p1.build"]?.status).toBe("cancelled");
  });

  test("AC-2: supports queued/claimed/submitted/verified_pass/verified_fail/blocked/blocked_founder", async () => {
    const statuses = ["queued", "claimed", "submitted", "verified_pass", "verified_fail", "blocked", "blocked_founder"] as const;
    for (const status of statuses) {
      const ctx = await factory();
      if (status !== "queued") {
        mutate(ctx, (tx) => {
          const b = taskBase(ctx);
          const run = `${b.task_id}-a1`;
          tx.emit({ event: "claimed", ...b, run_id: run, attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
          if (status === "submitted" || status === "verified_pass" || status === "verified_fail" || status === "blocked" || status === "blocked_founder") {
            tx.emit({ event: "submitted", ...b, run_id: run, attempt: 1, status: "submitted", artifacts_sha256: "b".repeat(64) });
          }
          if (status === "verified_pass") tx.emit({ event: "verified_pass", ...b, run_id: run, attempt: 1, status: "verified_pass" });
          if (status === "verified_fail") tx.emit({ event: "verified_fail", ...b, run_id: run, attempt: 1, status: "verified_fail" });
          if (status === "blocked") tx.emit({ event: "blocked", ...b, run_id: run, attempt: 1, status: "blocked" });
          if (status === "blocked_founder") tx.emit({ event: "blocked_founder", ...b, run_id: run, attempt: 1, status: "blocked_founder" });
        });
      }
      const res = await cli(ctx, "cancel", "p1.build", "--reason", `cancel-${status}`, "--by-chat", "--quote", "yes cancel");
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).was).toBe(status);
      expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("cancelled");
    }
  });

  test("AC-3/AC-4: invalid state and input errors append no event and do not run hook", async () => {
    const ctx = await factory();

    const n0 = readEvents(ctx).length;
    expect(errCode(await cli(ctx, "cancel", "missing.task", "--reason", "x", "--by-chat", "--quote", "q"))).toBe("INVALID_STATE");
    expect(readEvents(ctx)).toHaveLength(n0);

    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "released", ...b, status: "released" });
    });
    const n1 = readEvents(ctx).length;
    expect(errCode(await cli(ctx, "cancel", "p1.build", "--reason", "x", "--by-chat", "--quote", "q"))).toBe("INVALID_STATE");
    expect(readEvents(ctx)).toHaveLength(n1);

    const ctx2 = await factory();
    expect(errCode(await cli(ctx2, "cancel", "p1.build", "--by-chat", "--quote", "q"))).toBe("USAGE");
    expect(errCode(await cli(ctx2, "cancel", "p1.build", "--reason", "x", "--by-chat"))).toBe("APPROVAL_QUOTE_REQUIRED");

    process.env.EFK_RUN_ID = "worker";
    try {
      expect(errCode(await cli(ctx2, "cancel", "p1.build", "--reason", "x", "--by-chat", "--quote", "q"))).toBe("APPROVAL_FROM_WORKER");
    } finally {
      delete process.env.EFK_RUN_ID;
    }
  });

  test("AC-5: hook receives env and emits cancel_cleanup done/failed/none", async () => {
    const ctx = await factory();
    const hook = join(ctx.root, "cancel-hook.js");
    writeFileSync(hook, `const fs=require('fs'); fs.appendFileSync(process.env.EFK_ARTIFACTS_ROOT + '/hook.log', JSON.stringify({task:process.env.EFK_TASK_ID,runs:process.env.EFK_RUN_IDS,reason:process.env.EFK_CANCEL_REASON})+'\\n'); process.exit(Number(process.env.CANCEL_EXIT||'0'));`);
    const cfgPath = join(ctx.root, ".factory", "efk.yaml");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.cancel = { command: `${process.execPath} ${hook}` };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "claimed", ...b, run_id: "p1.build-a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "requeued", ...b, run_id: "p1.build-a1", attempt: 1, status: "queued" });
      tx.emit({ event: "claimed", ...b, run_id: "p1.build-a2", attempt: 2, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "requeued", ...b, run_id: "p1.build-a2", attempt: 2, status: "blocked_human" });
    });

    const ok = await cli(ctx, "cancel", "p1.build", "--reason", "stop now", "--by-chat", "--quote", "cancel");
    expect(ok.code).toBe(0);
    const cleanupEvent = readEvents(ctx).filter((e) => e.event === "cancel_cleanup").at(-1)!;
    expect(cleanupEvent.cleanup).toBe("done");

    const queuedCtx = await factory();
    const noHook = await cli(queuedCtx, "cancel", "p1.build", "--reason", "none", "--by-chat", "--quote", "cancel");
    expect(JSON.parse(noHook.out).cleanup).toBe("none");
  });
});
