import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDaemonHeartbeat, runDaemonTick, type DaemonRuntime } from "../src/commands/daemon";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { cli, draft, mkCtx } from "./helpers";

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function writePlanWithTasks(ctx: ReturnType<typeof mkCtx>, count: number): string {
  const tasks = Array.from({ length: count }, (_, i) => `  - id: build-${i + 1}\n    role: engineer\n    description: Build ${i + 1}\n    checks: [tests-pass]\n    rubric:\n      - { id: R1, criterion: ok }`).join("\n");
  const p = join(ctx.root, "plan.yaml");
  writeFileSync(p, `id: p1\ntier: AUTO\ntasks:\n${tasks}\n`);
  return p;
}

function setAdapters(
  ctx: ReturnType<typeof mkCtx>,
  opts: { workerScript: string; maxActiveRuns: number; withReviewer?: boolean },
): void {
  const cfgPath = join(ctx.root, ".factory", "efk.yaml");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.budgets = cfg.budgets ?? {};
  cfg.budgets.max_active_runs = opts.maxActiveRuns;
  cfg.adapters = cfg.adapters ?? {};
  cfg.adapters["slow-build"] = { mode: "run", model: "copilot/gpt-4o", worker_cmd: opts.workerScript };
  for (const r of cfg.roles as Array<{ id: string; adapter?: string }>) {
    if (r.id === "engineer") r.adapter = "slow-build";
  }
  if (opts.withReviewer) {
    cfg.adapters["slow-review"] = { mode: "run", model: "copilot/claude-3.5-sonnet", worker_cmd: opts.workerScript };
    for (const r of cfg.roles as Array<{ id: string; adapter?: string }>) {
      if (r.id === "reviewer") r.adapter = "slow-review";
    }
  }
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

describe("efk daemon parallel workers (self-66)", () => {
  // measured p95 2684ms x3
  test("AC-1: max_active_runs 3 starts 3 PRODUCE workers concurrently and leaves the 4th queued", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\nsleep 2\nif [ \"$EFK_ACTOR\" = \"agent:slow-build\" ]; then\n  dir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\n  mkdir -p \"$dir\"\n  cat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\n  cat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\n  cat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\nfi\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 3 });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 4));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    const runtime: DaemonRuntime = { inFlight: new Set(), settled: [], isShuttingDown: () => false };
    const tick = await runDaemonTick(ctx, runtime);
    expect(tick.runs).toBe(3);

    await waitFor(() => readEvents(ctx).filter((e) => e.event === "claimed").length === 3, 1000);
    const board = replay(readEvents(ctx));
    expect(Object.values(board.tasks).filter((t) => t.status === "queued").length).toBe(1);

    await waitFor(() => readEvents(ctx).some((e) => e.event === "submitted"), 3500);
    const events = readEvents(ctx);
    const claimedSeqs = events.filter((e) => e.event === "claimed").map((e) => e.seq).slice(0, 3);
    const firstSubmittedSeq = events.find((e) => e.event === "submitted")?.seq ?? Number.MAX_SAFE_INTEGER;
    expect(Math.max(...claimedSeqs)).toBeLessThan(firstSubmittedSeq);

    await Promise.allSettled(Array.from(runtime.inFlight).map((w) => w.promise));
  }, 9000);

  // measured p95 4834ms x3
  test("AC-2: tick returns before PRODUCE workers finish, then the next tick starts the 4th worker", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\nsleep 2\ndir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\nmkdir -p \"$dir\"\ncat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\ncat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\ncat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 3 });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 4));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    const runtime: DaemonRuntime = { inFlight: new Set(), settled: [], isShuttingDown: () => false };
    const t1Start = Date.now();
    const tick1 = await runDaemonTick(ctx, runtime);
    const t1Ms = Date.now() - t1Start;
    expect(tick1.runs).toBe(3);
    expect(t1Ms).toBeLessThan(1200);

    await waitFor(() => readEvents(ctx).filter((e) => e.event === "submitted").length === 3, 4500);
    expect(readEvents(ctx).filter((e) => e.event === "claimed").length).toBe(3);

    const t2Start = Date.now();
    const tick2 = await runDaemonTick(ctx, runtime);
    const t2Ms = Date.now() - t2Start;
    expect(tick2.runs).toBe(1);
    expect(t2Ms).toBeLessThan(1200);

    await waitFor(() => readEvents(ctx).filter((e) => e.event === "claimed").length === 4, 1000);
    await waitFor(() => readEvents(ctx).filter((e) => e.event === "submitted").length === 4, 4500);

    await Promise.allSettled(Array.from(runtime.inFlight).map((w) => w.promise));
  }, 15000);

  // measured p95 3242ms x3
  test("AC-3: with 2 submitted tasks and no review leases, one tick starts 2 VERIFY workers concurrently", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\nif [ \"$EFK_ACTOR\" = \"agent:slow-build\" ]; then\n  dir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\n  mkdir -p \"$dir\"\n  cat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\n  cat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\n  cat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\nelse\n  sleep 2\n  cat << 'EOF' > \"$EFK_RUN_DIR/review.json\"\n{"criteria":[{"id":"R1","score":1,"citation":"src/a.ts:1"}]}\nEOF\nfi\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 3, withReviewer: true });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 2));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    expect((await cli(ctx, "run-loop", "--role", "engineer", "--once")).code).toBe(0);
    expect((await cli(ctx, "run-loop", "--role", "engineer", "--once")).code).toBe(0);

    const runtime: DaemonRuntime = { inFlight: new Set(), settled: [], isShuttingDown: () => false };
    const tick = await runDaemonTick(ctx, runtime);
    expect(tick.runs).toBe(2);

    await waitFor(() => readEvents(ctx).filter((e) => e.event === "review_claimed").length === 2, 1000);
    const ev = readEvents(ctx);
    const claimMax = Math.max(...ev.filter((e) => e.event === "review_claimed").map((e) => e.seq));
    const firstVerified = ev.find((e) => e.event === "verified_pass" || e.event === "verified_fail")?.seq ?? Number.MAX_SAFE_INTEGER;
    expect(claimMax).toBeLessThan(firstVerified);

    await Promise.allSettled(Array.from(runtime.inFlight).map((w) => w.promise));
  }, 10000);

  // measured p95 2869ms x3
  test("AC-4: daemon heartbeat exposes in_flight {produce, verify} matching running workers", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\ntouch \"${ctx.root}/started-$EFK_RUN_ID\"\nsleep 2\ndir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\nmkdir -p \"$dir\"\ncat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\ncat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\ncat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 2 });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 2));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "daemon", "--interval", "30"], {
      cwd: ctx.root,
      env: { ...process.env, TMPDIR: ctx.root },
      stdout: "pipe",
      stderr: "pipe",
    });

    await waitFor(() => {
      const hb = readDaemonHeartbeat(ctx);
      return hb !== null && (hb.in_flight?.produce ?? 0) === 2 && (hb.in_flight?.verify ?? 0) === 0;
    }, 3000);

    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  }, 9000);

  test("AC-5: SIGTERM stops new starts, waits for in-flight workers, removes daemon.pid, and exits 0", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\ntouch \"${ctx.root}/started-$EFK_RUN_ID\"\nsleep 1\ntouch \"${ctx.root}/finished-$EFK_RUN_ID\"\ndir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\nmkdir -p \"$dir\"\ncat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\ncat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\ncat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 2 });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 4));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "daemon", "--interval", "30"], {
      cwd: ctx.root,
      env: { ...process.env, TMPDIR: ctx.root },
      stdout: "pipe",
      stderr: "pipe",
    });

    await waitFor(() => readdirSync(ctx.root).filter((n) => n.startsWith("started-")).length === 2, 3000);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);

    const started = readdirSync(ctx.root).filter((n) => n.startsWith("started-")).length;
    const finished = readdirSync(ctx.root).filter((n) => n.startsWith("finished-")).length;
    expect(started).toBe(2);
    expect(finished).toBe(2);

    const board = replay(readEvents(ctx));
    expect(Object.values(board.tasks).filter((t) => t.status === "submitted").length).toBe(2);
    expect(Object.values(board.tasks).filter((t) => t.status === "queued").length).toBe(2);
    expect(existsSync(join(ctx.root, ".factory", "daemon.pid"))).toBe(false);
  });

  test("AC-5: --once waits for workers started by the tick before exiting", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash\nsleep 1\ndir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"\nmkdir -p \"$dir\"\ncat << 'EOF' > \"$dir/test-report.json\"\n{"passed":3,"failed":0}\nEOF\ncat << 'EOF' > \"$dir/patch.diff\"\n+++ b/src/a.ts\nEOF\ncat << EOF > \"$EFK_RUN_DIR/result.json\"\n{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}\nEOF\n`,
      { mode: 0o755 },
    );
    setAdapters(ctx, { workerScript, maxActiveRuns: 2 });

    const planRes = await cli(ctx, "plan", "add", writePlanWithTasks(ctx, 2));
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    const startMs = Date.now();
    const res = await cli(ctx, "daemon", "--once");
    const elapsed = Date.now() - startMs;
    expect(res.code).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(900);

    const board = replay(readEvents(ctx));
    expect(Object.values(board.tasks).filter((t) => t.status === "submitted").length).toBe(2);
    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.in_flight?.produce ?? 0).toBe(0);
  });
});
