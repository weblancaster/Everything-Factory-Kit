import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { mutate } from "../src/state";
import { sha256 } from "../src/hash";
import { cancel } from "../src/commands/cancel";
import { readDaemonHeartbeat, runDaemonTick, writeDaemonHeartbeat, type DaemonRuntime } from "../src/commands/daemon";
import { planConfirm } from "../src/commands/pending";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

async function waitFor(fn: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout after ${timeoutMs}ms`);
    await Bun.sleep(50);
  }
}

async function factory(cancelCommand = "", mod: (d: Record<string, unknown>) => void = () => {}): Promise<ReturnType<typeof mkCtx>> {
  const ctx = mkCtx();
  const init = await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.approval = "chat";
    d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
    if (cancelCommand) d.cancel = { command: cancelCommand };
    mod(d);
  }));
  expect(init.code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
  return ctx;
}

async function waitForProcess(proc: ReturnType<typeof Bun.spawn>, timeoutMs = 10_000): Promise<number> {
  const timeout = Bun.sleep(timeoutMs).then(() => {
    throw new Error(`process did not exit within ${timeoutMs}ms`);
  });
  return await Promise.race([proc.exited, timeout]);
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

  test("AC-2: supports queued/claimed/submitted/verified_pass/verified_fail/blocked/blocked_human and removes cancelled verified_pass from pending releases", async () => {
    const statuses = ["queued", "claimed", "submitted", "verified_pass", "verified_fail", "blocked", "blocked_human"] as const;
    for (const status of statuses) {
      const ctx = await factory();
      if (status !== "queued") {
        mutate(ctx, (tx) => {
          const b = taskBase(ctx);
          const run = `${b.task_id}-a1`;
          tx.emit({ event: "claimed", ...b, run_id: run, attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
          if (status === "submitted" || status === "verified_pass" || status === "verified_fail" || status === "blocked" || status === "blocked_human") {
            tx.emit({ event: "submitted", ...b, run_id: run, attempt: 1, status: "submitted", artifacts_sha256: "b".repeat(64) });
            mkdirSync(join(ctx.root, ".factory", "runs", run), { recursive: true });
            mkdirSync(join(ctx.root, ".factory", "artifacts", run), { recursive: true });
            writeFileSync(join(ctx.root, ".factory", "runs", run, "verdict.json"), JSON.stringify({ pass: true, l2: [] }));
            writeFileSync(join(ctx.root, ".factory", "artifacts", run, "pr.json"), JSON.stringify({ number: 123, branch: `b-${run}`, head_sha: "a".repeat(40) }));
          }
          if (status === "verified_pass") tx.emit({ event: "verified_pass", ...b, run_id: run, attempt: 1, status: "verified_pass" });
          if (status === "verified_fail") tx.emit({ event: "verified_fail", ...b, run_id: run, attempt: 1, status: "verified_fail" });
          if (status === "blocked") tx.emit({ event: "blocked", ...b, run_id: run, attempt: 1, status: "blocked" });
          if (status === "blocked_human") tx.emit({ event: "blocked_human", ...b, run_id: run, attempt: 1, status: "blocked_human" });
        });
      }
      const pendingBefore = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string }> };
      const hadRelease = pendingBefore.items.some((i) => i.kind === "release");
      const res = await cli(ctx, "cancel", "p1.build", "--reason", `cancel-${status}`, "--by-chat", "--quote", "yes cancel");
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).was).toBe(status);
      expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("cancelled");
      if (status === "verified_pass") {
        expect(hadRelease).toBe(true);
        const pendingAfter = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string }> };
        expect(pendingAfter.items.some((i) => i.kind === "release")).toBe(false);
      }
    }
  });

  test("AC-3: released/cancelled/unknown are INVALID_STATE, append no event, and do not run hook marker", async () => {
    const ctx = await factory(`${process.execPath} -e "require('node:fs').writeFileSync('${join(process.cwd(), 'cancel-hit.marker').replaceAll("'", "\\'")}', '1')"`);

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
    await cli(ctx2, "cancel", "p1.build", "--reason", "x", "--by-chat", "--quote", "q");
    const n2 = readEvents(ctx2).length;
    expect(errCode(await cli(ctx2, "cancel", "p1.build", "--reason", "x", "--by-chat", "--quote", "q"))).toBe("INVALID_STATE");
    expect(readEvents(ctx2)).toHaveLength(n2);

    expect(existsSync(join(process.cwd(), "cancel-hit.marker"))).toBe(false);
  });

  test("AC-4: no --confirm required; missing quote/reason/worker env fail and append no event", async () => {
    const ctx = await factory();
    const n0 = readEvents(ctx).length;
    expect(errCode(await cli(ctx, "cancel", "p1.build", "--by-chat", "--quote", "q"))).toBe("USAGE");
    expect(readEvents(ctx)).toHaveLength(n0);

    const n1 = readEvents(ctx).length;
    expect(errCode(await cli(ctx, "cancel", "p1.build", "--reason", "x", "--by-chat"))).toBe("APPROVAL_QUOTE_REQUIRED");
    expect(readEvents(ctx)).toHaveLength(n1);

    process.env.EFK_RUN_ID = "worker";
    try {
      const n2 = readEvents(ctx).length;
      expect(errCode(await cli(ctx, "cancel", "p1.build", "--reason", "x", "--by-chat", "--quote", "q"))).toBe("APPROVAL_FROM_WORKER");
      expect(readEvents(ctx)).toHaveLength(n2);
    } finally {
      delete process.env.EFK_RUN_ID;
    }

    const ok = await cli(ctx, "cancel", "p1.build", "--reason", "works", "--by-chat", "--quote", "cancel now");
    expect(ok.code).toBe(0);
    expect(ok.err).toBe("");
  });

  test("AC-5: hook contract for queued and multi-run done/failed/none, env, run order, and log paths", async () => {
    const ctx = await factory();
    const hook = join(ctx.root, "cancel-hook.js");
    const hookOut = join(ctx.root, "hook-lines.jsonl");
    writeFileSync(hook, `
const fs=require('node:fs');
const path=require('node:path');
const payload={
  task:process.env.EFK_TASK_ID,
  runs:process.env.EFK_RUN_IDS,
  reason:process.env.EFK_CANCEL_REASON,
  artifacts:process.env.EFK_ARTIFACTS_ROOT,
};
fs.appendFileSync(${JSON.stringify(hookOut)}, JSON.stringify(payload)+'\\n');
process.exit(Number(process.env.CANCEL_EXIT||'0'));
`);
    const cfgPath = join(ctx.root, ".factory", "efk.yaml");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.cancel = { command: `${process.execPath} ${hook}` };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "claimed", ...b, run_id: "a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "requeued", ...b, run_id: "a1", attempt: 1, status: "queued" });
      tx.emit({ event: "claimed", ...b, run_id: "a2", attempt: 2, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "requeued", ...b, run_id: "a2", attempt: 2, status: "queued" });
      tx.emit({ event: "claimed", ...b, run_id: "a3", attempt: 3, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "blocked_human", ...b, run_id: "a3", attempt: 3, status: "blocked_human", error_code: "x" });
    });

    const ok = await cli(ctx, "cancel", "p1.build", "--reason", "stop now", "--by-chat", "--quote", "cancel");
    expect(ok.code).toBe(0);
    const cleanupEvent = readEvents(ctx).filter((e) => e.event === "cancel_cleanup").at(-1)!;
    expect(cleanupEvent.cleanup).toBe("done");
    const lines = readFileSync(hookOut, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>);
    const last = lines.at(-1)!;
    expect(last.task).toBe("p1.build");
    expect(last.runs).toBe("a1 a2 a3");
    expect(last.reason).toBe("stop now");
    expect(last.artifacts).toBe(join(ctx.root, ".factory", "artifacts"));

    process.env.CANCEL_EXIT = "3";
    try {
      const ctxFail = await factory(`${process.execPath} ${hook}`);
      const fail = await cli(ctxFail, "cancel", "p1.build", "--reason", "boom", "--by-chat", "--quote", "cancel");
      expect(fail.code).toBe(0);
      expect(JSON.parse(fail.out).cleanup).toBe("failed");
      const failedEv = readEvents(ctxFail).filter((e) => e.event === "cancel_cleanup").at(-1)!;
      expect(failedEv.cleanup).toBe("failed");
      expect(failedEv.cleanup_exit).toBe(3);
      expect(replay(readEvents(ctxFail)).tasks["p1.build"]?.status).toBe("cancelled");
    } finally {
      delete process.env.CANCEL_EXIT;
    }

    const queuedCtx = await factory(`${process.execPath} ${hook}`);
    const noRun = await cli(queuedCtx, "cancel", "p1.build", "--reason", "queued", "--by-chat", "--quote", "cancel");
    expect(noRun.code).toBe(0);
    const queuedCleanup = readEvents(queuedCtx).filter((e) => e.event === "cancel_cleanup").at(-1)!;
    expect(queuedCleanup.run_id).toBeNull();
    expect(queuedCleanup.attempt).toBe(0);
    expect(existsSync(join(queuedCtx.root, ".factory", "cancel", "p1.build.log"))).toBe(true);

    const noneCtx = await factory();
    const none = await cli(noneCtx, "cancel", "p1.build", "--reason", "none", "--by-chat", "--quote", "cancel");
    expect(JSON.parse(none.out).cleanup).toBe("none");
  });

  test("AC-6: lock free during hook, stale dead pid settles fast, and duplicate op-id does not rerun hook", async () => {
    const ctx = await factory();
    const started = join(ctx.root, "hook-started");
    const countPath = join(ctx.root, "hook-count");
    const hook = join(ctx.root, "cancel-lock-hook.js");
    writeFileSync(hook, `
const fs=require('node:fs');
const p=${JSON.stringify(countPath)};
const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;
fs.writeFileSync(p, String(n+1));
fs.writeFileSync(${JSON.stringify(started)}, '1');
setTimeout(()=>process.exit(0), 900);
`);
    const cfgPath = join(ctx.root, ".factory", "efk.yaml");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.cancel = { command: `${process.execPath} ${hook}` };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "claimed", ...b, run_id: "p1.build-a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
    });
    mkdirSync(join(ctx.root, ".factory", "runs", "p1.build-a1"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", "p1.build-a1", "worker.pid"), "999999\n");

    const t0 = Date.now();
    const cancelling = cancel({ ...ctx, opId: "cancel-lock" }, "p1.build", { reason: "stop", byChat: true, quote: "cancel" });
    await waitFor(() => existsSync(started));
    const board = await cli(ctx, "board");
    expect(board.code).toBe(0);
    await cancelling;
    expect(Date.now() - t0).toBeLessThan(2200);

    const dupCtx = await factory();
    const dupCount = join(dupCtx.root, "hook-count");
    const dupHook = join(dupCtx.root, "dup-hook.js");
    writeFileSync(dupHook, `
const fs=require('node:fs');
const p=${JSON.stringify(dupCount)};
const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;
fs.writeFileSync(p, String(n+1));
process.exit(0);
`);
    const dupCfgPath = join(dupCtx.root, ".factory", "efk.yaml");
    const dupCfg = JSON.parse(readFileSync(dupCfgPath, "utf8")) as Record<string, unknown>;
    dupCfg.cancel = { command: `${process.execPath} ${dupHook}` };
    writeFileSync(dupCfgPath, JSON.stringify(dupCfg, null, 2));

    const first = await cancel({ ...dupCtx, opId: "same-op" }, "p1.build", { reason: "dup", byChat: true, quote: "cancel" });
    const second = await cancel({ ...dupCtx, opId: "same-op" }, "p1.build", { reason: "dup", byChat: true, quote: "cancel" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(readFileSync(dupCount, "utf8").trim()).toBe("1");
  });

  // measured p95 3121ms x3
  test("AC-6: mid-build cancel stops run-mode PRODUCE worker within 10s, starts cleanup only after worker.pid is gone, and records cancelled outcome without submit", async () => {
    const workerStarted = join(process.cwd(), `cancel-produce-started-${Date.now()}-${Math.random().toString(16).slice(2)}.marker`);
    const hookState = join(process.cwd(), `cancel-produce-hook-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const worker = join(process.cwd(), `cancel-produce-worker-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
    const hook = join(process.cwd(), `cancel-produce-hook-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
    writeFileSync(worker, `
const fs=require('node:fs');
fs.writeFileSync(${JSON.stringify(workerStarted)}, '1');
process.on('SIGTERM', ()=>process.exit(0));
setTimeout(()=>process.exit(0), 60000);
`);
    writeFileSync(hook, `
const fs=require('node:fs');
const path=require('node:path');
const run=(process.env.EFK_RUN_IDS||'').trim().split(/\\s+/).filter(Boolean).at(-1)||'';
const pidPath=run?path.join(process.env.EFK_ARTIFACTS_ROOT,'..','runs',run,'worker.pid'):'';
const pidExists=pidPath?fs.existsSync(pidPath):false;
fs.writeFileSync(${JSON.stringify(hookState)}, JSON.stringify({run, pidExists}));
process.exit(0);
`);

    const ctx = await factory(`${process.execPath} ${hook}`, (d) => {
      (d.budgets as Record<string, unknown>).wall_sec = 120;
      d.adapters = { runprod: { mode: "run", worker_cmd: `${process.execPath} ${worker}` } };
      const roles = d.roles as Array<Record<string, unknown>>;
      const engineer = roles.find((r) => r.id === "engineer");
      if (engineer) engineer.adapter = "runprod";
    });

    const proc = Bun.spawn([process.execPath, join(process.cwd(), "src", "cli.ts"), "run-loop", "--role", "engineer", "--once"], {
      cwd: ctx.root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    await waitFor(() => existsSync(workerStarted));
    const task = replay(readEvents(ctx)).tasks["p1.build"];
    expect(task?.status).toBe("claimed");
    const startedCancelAt = Date.now();
    const c = await cli(ctx, "cancel", "p1.build", "--reason", "stop build", "--by-chat", "--quote", "cancel");
    expect(c.code).toBe(0);

    expect(await waitForProcess(proc, 10_000)).toBe(0);
    expect(Date.now() - startedCancelAt).toBeLessThan(10_000);
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(err).toBe("");
    const run = JSON.parse(out) as { runs: Array<{ outcome: string; run_id: string }> };
    expect(run.runs[0]?.outcome).toBe("cancelled");

    const appended = readEvents(ctx);
    const submittedForRun = appended.filter((e) => e.event === "submitted" && e.run_id === run.runs[0]?.run_id);
    expect(submittedForRun).toHaveLength(0);
    expect(replay(appended).tasks["p1.build"]?.status).toBe("cancelled");

    await waitFor(() => existsSync(hookState));
    const hookPayload = JSON.parse(readFileSync(hookState, "utf8")) as { pidExists: boolean; run: string };
    expect(hookPayload.run).toBe(run.runs[0]?.run_id ?? "");
    expect(hookPayload.pidExists).toBe(false);
  }, 10000);

  test("AC-6: cancelling between claim and spawn skips worker command start marker", async () => {
    const marker = join(process.cwd(), `cancel-race-marker-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const worker = join(process.cwd(), `cancel-race-worker-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`);
    writeFileSync(worker, `#!/bin/sh\nsleep 3\necho started > ${JSON.stringify(marker)}\nsleep 60\n`);
    const ctx = await factory("", (d) => {
      (d.budgets as Record<string, unknown>).wall_sec = 120;
      d.adapters = { runprod: { mode: "run", worker_cmd: `sh ${worker}` } };
      const roles = d.roles as Array<Record<string, unknown>>;
      const engineer = roles.find((r) => r.id === "engineer");
      if (engineer) engineer.adapter = "runprod";
    });

    const proc = Bun.spawn([process.execPath, join(process.cwd(), "src", "cli.ts"), "run-loop", "--role", "engineer", "--once"], {
      cwd: ctx.root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    await waitFor(() => readEvents(ctx).some((e) => e.event === "claimed" && e.task_id === "p1.build"));
    const c = await cli(ctx, "cancel", "p1.build", "--reason", "claim race", "--by-chat", "--quote", "cancel");
    expect(c.code).toBe(0);
    expect(await waitForProcess(proc, 10_000)).toBe(0);

    expect(existsSync(marker)).toBe(false);
    const out = await new Response(proc.stdout).text();
    const run = JSON.parse(out) as { runs: Array<{ outcome: string }> };
    expect(run.runs[0]?.outcome).toBe("cancelled");
  }, 20_000);

  // measured p95 2714ms x3
  test("AC-7: mid-review cancel stops run-mode VERIFY worker within 10s and appends no verify/review-failure event", async () => {
    const reviewStarted = join(process.cwd(), `cancel-review-started-${Date.now()}-${Math.random().toString(16).slice(2)}.marker`);
    const reviewWorker = join(process.cwd(), `cancel-review-worker-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
    writeFileSync(reviewWorker, `
const fs=require('node:fs');
fs.writeFileSync(${JSON.stringify(reviewStarted)}, '1');
process.on('SIGTERM', ()=>process.exit(0));
setTimeout(()=>process.exit(0), 60000);
`);

    const ctx = await factory("", (d) => {
      (d.budgets as Record<string, unknown>).wall_sec = 120;
      d.adapters = { runverify: { mode: "run", worker_cmd: `${process.execPath} ${reviewWorker}` } };
      const roles = d.roles as Array<Record<string, unknown>>;
      const reviewer = roles.find((r) => r.id === "reviewer");
      if (reviewer) reviewer.adapter = "runverify";
    });
    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "claimed", ...b, run_id: "p1.build-a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "submitted", ...b, run_id: "p1.build-a1", attempt: 1, status: "submitted", artifacts_sha256: "b".repeat(64) });
    });
    const runDir = join(ctx.root, ".factory", "runs", "p1.build-a1");
    const artDir = join(ctx.root, ".factory", "artifacts", "p1.build-a1");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "note.txt"), "ok");
    writeFileSync(join(runDir, "result.json"), JSON.stringify({ summary: "ok", artifacts: [".factory/artifacts/p1.build-a1/note.txt"] }));
    writeFileSync(join(runDir, "rubric.json"), JSON.stringify({ criteria: [{ id: "AC-7", text: "x" }] }));

    const proc = Bun.spawn([process.execPath, join(process.cwd(), "src", "cli.ts"), "run-loop", "--role", "reviewer", "--once"], {
      cwd: ctx.root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    await waitFor(() => existsSync(reviewStarted));

    const before = readEvents(ctx).length;
    const startedCancelAt = Date.now();
    const c = await cli(ctx, "cancel", "p1.build", "--reason", "stop review", "--by-chat", "--quote", "cancel");
    expect(c.code).toBe(0);
    expect(await waitForProcess(proc, 10_000)).toBe(0);
    expect(Date.now() - startedCancelAt).toBeLessThan(10_000);

    const out = await new Response(proc.stdout).text();
    const run = JSON.parse(out) as { runs: Array<{ outcome: string }> };
    expect(run.runs[0]?.outcome).toBe("cancelled");

    const appended = readEvents(ctx).slice(before);
    expect(appended.some((e) => e.event === "verified_pass" || e.event === "verified_fail" || e.event === "review_failed")).toBe(false);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("cancelled");
  }, 9000);

  test("AC-8: late arrivals fail on cancelled, next does not reclaim, and re-approve unchanged plan keeps cancelled", async () => {
    const ctx = await factory();
    mutate(ctx, (tx) => {
      const b = taskBase(ctx);
      tx.emit({ event: "claimed", ...b, run_id: "p1.build-a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
    });
    expect((await cli(ctx, "cancel", "p1.build", "--reason", "done", "--by-chat", "--quote", "cancel")).code).toBe(0);

    const n0 = readEvents(ctx).length;
    expect(errCode(await cli(ctx, "submit", "p1.build-a1"))).toBe("INVALID_STATE");
    expect(errCode(await cli(ctx, "verify", "p1.build-a1", "--verdict", join(ctx.root, "missing.json")))).toBe("INVALID_STATE");
    expect(errCode(await cli(ctx, "release", "p1.build-a1"))).toBe("INVALID_STATE");
    expect(readEvents(ctx)).toHaveLength(n0);

    const nextRes = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { task: string | null };
    expect(nextRes.task).toBeNull();

    const tok = planConfirm(replay(readEvents(ctx)), "p1");
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", tok)).code).toBe(0);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("cancelled");
  });

  test("AC-9: daemon tick settling a cancelled worker keeps the role failure count at 0", async () => {
    const ctx = await factory();
    writeDaemonHeartbeat(ctx, {
      pid: process.pid,
      started_at: new Date().toISOString(),
      last_tick_at: new Date().toISOString(),
      ticks: 1,
      in_flight: { produce: 0, verify: 0 },
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
      roles: { engineer: { failures: 2, next_at: new Date(Date.now() + 60_000).toISOString(), paused: null } },
      paused: null,
      budget_resume: { day_key: null, iso_week_key: null },
    });

    const runtime: DaemonRuntime = {
      inFlight: new Set(),
      settled: [{
        kind: "produce",
        roleId: "engineer",
        runs: [{ run_id: "p1.build-a1", outcome: "cancelled", exit_code: 0 }],
      }],
      isShuttingDown: () => false,
    };

    const tick = await runDaemonTick(ctx, runtime);
    expect(tick.roles.engineer).toEqual({ failures: 0, next_at: null, paused: null });
    expect(readDaemonHeartbeat(ctx)?.roles?.engineer?.failures).toBe(2);
  });

  test("AC-11/AC-12: doctor/apply/compile-workflows wiring and human verb/docs references", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const d1 = draft(ctx, (d) => {
      d.approval = "chat";
      d.release = { command: "true" };
      delete d.cancel;
    });
    expect((await cli(ctx, "init", "--from", d1)).code).toBe(0);

    const doctorWarn = JSON.parse((await cli(ctx, "doctor", "--json")).out) as { findings: Array<{ code: string }> };
    expect(doctorWarn.findings.some((x) => x.code === "CANCEL_HOOK_MISSING")).toBe(true);

    const d2 = draft(ctx, (d) => {
      d.approval = "chat";
      d.release = { command: "true" };
      d.cancel = { command: "echo cancel" };
    });
    const preview = JSON.parse((await cli(ctx, "apply", d2)).out) as { changes?: { cancel?: { from: string; to: string } } };
    expect(preview.changes?.cancel).toEqual({ from: "", to: "echo cancel" });

    const ctxNoWarn = mkCtx({ prompter: fakePrompter(() => "", false) });
    const dNoWarn = draft(ctxNoWarn, (d) => {
      d.approval = "chat";
      d.release = { command: "true" };
      d.cancel = { command: "echo cancel" };
    });
    expect((await cli(ctxNoWarn, "init", "--from", dNoWarn)).code).toBe(0);
    const doctorNoWarn = JSON.parse((await cli(ctxNoWarn, "doctor", "--json")).out) as { findings: Array<{ code: string }> };
    expect(doctorNoWarn.findings.some((x) => x.code === "CANCEL_HOOK_MISSING")).toBe(false);

    const wf = join(process.cwd(), "test", "fixtures", "workflows-2wf.md");
    const compiled = (await cli(mkCtx(), "compile-workflows", wf)).out;
    expect(compiled).toContain("cancel:");
    expect(compiled).toContain("  {}");

    const registry = readFileSync(join(process.cwd(), "src", "commands", "registry.ts"), "utf8");
    expect(registry).toContain('{ verb: "cancel", args: "<task_id>"');
    expect(registry).toContain('human: true');

    const reference = readFileSync(join(process.cwd(), "docs", "reference.md"), "utf8");
    expect(reference).toContain("efk cancel <task_id>");
    expect(reference).toContain("Non-software example");
  });
});
