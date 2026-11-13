import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, mkCtx, writePlan } from "./helpers";
import { buildView } from "../src/watch/model";
import { loadConfig } from "../src/config";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { daemonStatus, readDaemonHeartbeat, readDaemonPid } from "../src/commands/daemon";

describe("efk daemon (self-53)", () => {
  test("AC-1: One tick (--once) with a fake run adapter drives a queued task through submitted and verified_pass, and releases it when tier is AUTO", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx, (d) => {
      d.adapters = {
        "pi-build": {
          mode: "run",
          model: "copilot/gpt-4o",
          worker_cmd: "bash -c 'echo done'",
        },
        "pi-review": {
          mode: "run",
          model: "copilot/claude-3.5-sonnet",
          worker_cmd: "bash -c 'echo done'",
        },
      };
      (d.roles as Array<{ id: string; adapter?: string }>).forEach((r) => {
        if (r.id === "engineer") r.adapter = "pi-build";
        if (r.id === "reviewer") r.adapter = "pi-review";
      });
    });
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    // Plan with AUTO tier (software-plan.yaml is AUTO by default)
    const planFile = writePlan(ctx, "plan.yaml");
    const planRes = await cli(ctx, "plan", "add", planFile);
    expect(planRes.code).toBe(0);
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;

    // Approve the plan so tasks are queued
    expect((await cli(ctx, "approve", planId)).code).toBe(0);

    // Set up adapter worker commands that write appropriate deliverables:
    // Engineer worker creates result.json with test report & patch.diff
    // Reviewer worker creates review.json
    const cfgPath = join(ctx.root, ".factory", "efk.yaml");
    const rawCfg = readFileSync(cfgPath, "utf8");
    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash
if [ "$EFK_ACTOR" = "agent:pi-build" ]; then
  dir="$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID"
  mkdir -p "$dir"
  cat << 'EOF' > "$dir/test-report.json"
{"passed": 3, "failed": 0}
EOF
  cat << 'EOF' > "$dir/patch.diff"
+++ b/src/a.ts
EOF
  cat << EOF > "$EFK_RUN_DIR/result.json"
{"summary": "built successfully", "artifacts": [".factory/artifacts/$EFK_RUN_ID/test-report.json", ".factory/artifacts/$EFK_RUN_ID/patch.diff"]}
EOF
elif [ "$EFK_ACTOR" = "agent:pi-review" ]; then
  mkdir -p "$EFK_RUN_DIR"
  cat << 'EOF' > "$EFK_RUN_DIR/review.json"
{"criteria": [{"id": "R1", "score": 1, "citation": "src/a.ts:1"}]}
EOF
fi
`,
      { mode: 0o755 },
    );

    const cfg = JSON.parse(rawCfg);
    cfg.adapters["pi-build"].worker_cmd = workerScript;
    cfg.adapters["pi-review"].worker_cmd = workerScript;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const eventsBeforeDaemon = readEvents(ctx).length;

    // Run daemon with --once across three ticks (produce -> verify -> release)
    const res1 = await cli(ctx, "daemon", "--once");
    expect(res1.code).toBe(0);
    expect(JSON.parse(res1.out)).toEqual({ ok: true });
    const res2 = await cli(ctx, "daemon", "--once");
    expect(res2.code).toBe(0);
    const res3 = await cli(ctx, "daemon", "--once");
    expect(res3.code).toBe(0);

    // Check heartbeat from the last tick
    const hb = readDaemonHeartbeat(ctx);
    expect(hb).not.toBeNull();
    expect(hb!.ticks).toBe(1);
    expect(hb!.last_tick.runs).toBeGreaterThanOrEqual(0);
    expect(hb!.last_tick.releases).toBe(1);

    // Task is now released
    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("released");

    // Check emitted events during the daemon run: daemon emitted task advancement events, never human verbs (approve, unblock, unlock)
    const daemonEvents = readEvents(ctx).slice(eventsBeforeDaemon);
    const forbiddenHumanEvents = new Set(["plan_approved", "unblocked", "lock_forced", "role_prompt_approved"]);
    for (const ev of daemonEvents) {
      expect(forbiddenHumanEvents.has(ev.event)).toBe(false);
    }
  });

  test("AC-6: Actor: a human EFK_ACTOR is refused", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    const prevActor = process.env.EFK_ACTOR;
    try {
      process.env.EFK_ACTOR = "human:alice";
      const res = await cli(ctx, "daemon", "--once");
      expect(res.code).toBe(1);
      expect(res.err).toContain("daemon runs as an agent");
    } finally {
      if (prevActor !== undefined) process.env.EFK_ACTOR = prevActor;
      else delete process.env.EFK_ACTOR;
    }
  });

  test("AC-4: Single instance: a live daemon.pid -> DAEMON_RUNNING; a stale pid is replaced", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    // Write a live pid (current process pid)
    const pidPath = join(ctx.root, ".factory", "daemon.pid");
    writeFileSync(pidPath, `${process.pid}\n`);

    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(1);
    expect(res.err).toContain("DAEMON_RUNNING");

    // Write a dead pid (e.g. 999999)
    writeFileSync(pidPath, "999999\n");
    const res2 = await cli(ctx, "daemon", "--once");
    expect(res2.code).toBe(0);
    expect(readDaemonPid(ctx)).toBeNull(); // cleanly removed on exit
  });

  test("AC-2: Human tiers: a HUMAN-tier verified_pass task is left for efk pending and never released by the daemon", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx, (d) => {
      d.adapters = {
        "pi-build": { mode: "run", model: "copilot/gpt-4o", worker_cmd: "bash -c 'echo done'" },
        "pi-review": { mode: "run", model: "copilot/claude-3.5-sonnet", worker_cmd: "bash -c 'echo done'" },
      };
      (d.roles as Array<{ id: string; adapter?: string }>).forEach((r) => {
        if (r.id === "engineer") r.adapter = "pi-build";
        if (r.id === "reviewer") r.adapter = "pi-review";
      });
    });
    await cli(ctx, "init", "--from", draftPath);

    // Plan 1: HUMAN tier
    const planFile1 = writePlan(ctx, "plan1.yaml", (s) =>
      s.replace("id: p1", "id: p1").replace("tier: AUTO", "tier: HUMAN"),
    );
    const planRes1 = await cli(ctx, "plan", "add", planFile1);
    const planId1 = (JSON.parse(planRes1.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId1);

    // Plan 2: FOUNDER tier
    const planFile2 = writePlan(ctx, "plan2.yaml", (s) =>
      s.replace("id: p1", "id: p2").replace("tier: AUTO", "tier: FOUNDER"),
    );
    const planRes2 = await cli(ctx, "plan", "add", planFile2);
    const planId2 = (JSON.parse(planRes2.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId2);

    // Wire worker
    const cfgPath = join(ctx.root, ".factory", "efk.yaml");
    const rawCfg = readFileSync(cfgPath, "utf8");
    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(
      workerScript,
      `#!/bin/bash
if [ "$EFK_ACTOR" = "agent:pi-build" ]; then
  dir="$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID"
  mkdir -p "$dir"
  cat << 'EOF' > "$dir/test-report.json"
{"passed": 3, "failed": 0}
EOF
  cat << 'EOF' > "$dir/patch.diff"
+++ b/src/a.ts
EOF
  cat << EOF > "$EFK_RUN_DIR/result.json"
{"summary": "built successfully", "artifacts": [".factory/artifacts/$EFK_RUN_ID/test-report.json", ".factory/artifacts/$EFK_RUN_ID/patch.diff"]}
EOF
elif [ "$EFK_ACTOR" = "agent:pi-review" ]; then
  mkdir -p "$EFK_RUN_DIR"
  cat << 'EOF' > "$EFK_RUN_DIR/review.json"
{"criteria": [{"id": "R1", "score": 1, "citation": "src/a.ts:1"}]}
EOF
fi
`,
      { mode: 0o755 },
    );
    const cfg = JSON.parse(rawCfg);
    cfg.adapters["pi-build"].worker_cmd = workerScript;
    cfg.adapters["pi-review"].worker_cmd = workerScript;
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    // Tick 1: produce first task
    const res1 = await cli(ctx, "daemon", "--once");
    expect(res1.code).toBe(0);

    // Tick 2: produce second task + verify first task
    const res2 = await cli(ctx, "daemon", "--once");
    expect(res2.code).toBe(0);

    // Tick 3: verify second task
    const res3 = await cli(ctx, "daemon", "--once");
    expect(res3.code).toBe(0);

    const board = replay(readEvents(ctx));
    // Both must be verified_pass, but NOT released
    expect(board.tasks[`${planId1}.build`]?.status).toBe("verified_pass");
    expect(board.tasks[`${planId1}.build`]?.tier).toBe("HUMAN");
    expect(board.tasks[`${planId2}.build`]?.status).toBe("verified_pass");
    expect(board.tasks[`${planId2}.build`]?.tier).toBe("HUMAN");

    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.last_tick.releases).toBe(0);

    // Both tasks appear in efk pending waiting for human release (item id is the run_id, item kind is "release")
    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as {
      items: { kind: string; id: string; command: string }[];
    };
    const humanPending = pending.items.find((i) => i.kind === "release" && i.id.startsWith(`${planId1}.`));
    const founderPending = pending.items.find((i) => i.kind === "release" && i.id.startsWith(`${planId2}.`));
    expect(humanPending).toBeDefined();
    expect(founderPending).toBeDefined();
    expect(humanPending?.command).toContain(`release ${planId1}.build-a1`);
    expect(founderPending?.command).toContain(`release ${planId2}.build-a1`);
  });

  test("AC-5: Heartbeat: daemon.json has pid, last_tick_at, ticks and per-step counts after a tick, and daemon status reports running", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    // When never run
    const st1 = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(st1.running).toBe(false);
    expect(st1.ticks).toBe(0);

    // After once run
    await cli(ctx, "daemon", "--once");
    const st2 = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(st2.running).toBe(false);
    expect(st2.ticks).toBe(1);
    expect(st2.started_at).not.toBe("");
    expect(st2.last_tick_at).not.toBe("");
    expect(typeof st2.last_tick_at).toBe("string");
    expect(st2.pid).toBe(process.pid);

    // Assert heartbeat file directly: pid, last_tick_at, ticks, per-step counts
    const hb = readDaemonHeartbeat(ctx);
    expect(hb).not.toBeNull();
    expect(hb!.pid).toBe(process.pid);
    expect(typeof hb!.last_tick_at).toBe("string");
    expect(hb!.last_tick_at).not.toBe("");
    expect(hb!.ticks).toBe(1);
    expect(typeof hb!.last_tick.plan_reviews).toBe("number");
    expect(typeof hb!.last_tick.runs).toBe("number");
    expect(typeof hb!.last_tick.releases).toBe("number");
    expect(Array.isArray(hb!.last_tick.errors)).toBe(true);
    expect(hb!.last_tick.plan_reviews).toBe(0);
    expect(hb!.last_tick.runs).toBe(0);
    expect(hb!.last_tick.releases).toBe(0);
    expect(hb!.last_tick.errors).toEqual([]);

    // When daemon pid is alive
    const pidPath = join(ctx.root, ".factory", "daemon.pid");
    writeFileSync(pidPath, `${process.pid}\n`);
    const st3 = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(st3.running).toBe(true);
    expect(st3.pid).toBe(process.pid);
    expect(st3.last_tick_at).toBe(hb!.last_tick_at);
    expect(st3.last_tick.plan_reviews).toBe(0);
    expect(st3.last_tick.runs).toBe(0);
    expect(st3.last_tick.releases).toBe(0);
    expect(st3.last_tick.errors).toEqual([]);
    if (existsSync(pidPath)) writeFileSync(pidPath, "");
  });

  test("AC-1: daemon status reports interval_sec", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    const neverRun = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(neverRun.interval_sec).toBe(30);

    await cli(ctx, "daemon", "--once", "--interval", "9");
    const st = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(st.interval_sec).toBe(9);

    const hbPath = join(ctx.root, ".factory", "daemon.json");
    const raw = JSON.parse(readFileSync(hbPath, "utf8")) as Record<string, unknown>;
    delete raw.interval_sec;
    writeFileSync(hbPath, `${JSON.stringify(raw, null, 2)}\n`);

    const fallback = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(fallback.interval_sec).toBe(30);
  });

  test("AC-7: Watch view model exposes daemon {running, last_tick_at}", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    // Initial view: daemon not running
    const cfg = loadConfig(ctx);
    const v1 = buildView(cfg, readEvents(ctx), undefined, new Date(), { root: ctx.root });
    expect(v1.daemon).toBeDefined();
    expect(v1.daemon?.running).toBe(false);
    expect(v1.daemon?.last_tick_at).toBeNull();

    // After daemon once tick
    await cli(ctx, "daemon", "--once");
    const v2 = buildView(cfg, readEvents(ctx), undefined, new Date(), { root: ctx.root });
    expect(v2.daemon?.running).toBe(false);
    expect(typeof v2.daemon?.last_tick_at).toBe("string");

    // If daemon pid is active
    writeFileSync(join(ctx.root, ".factory", "daemon.pid"), `${process.pid}\n`);
    const v3 = buildView(cfg, readEvents(ctx), undefined, new Date(), { root: ctx.root });
    expect(v3.daemon?.running).toBe(true);
    // Cleanup
    const pidPath = join(ctx.root, ".factory", "daemon.pid");
    if (existsSync(pidPath)) writeFileSync(pidPath, "");
  });

  // measured p95 4145ms x3
  test("AC-8: Robustness: --interval below 5 is refused (USAGE) and the default is 30; a worker loop that throws is recorded in daemon.json errors and the tick continues; SIGTERM during a tick finishes the tick, removes daemon.pid and exits 0", async () => {
    // 1. --interval below 5 is refused (USAGE) and the default is 30
    const ctx1 = mkCtx();
    const draftPath1 = draft(ctx1);
    await cli(ctx1, "init", "--from", draftPath1);

    const res1 = await cli(ctx1, "daemon", "--interval", "4");
    expect(res1.code).toBe(1);
    expect(res1.err).toContain("invalid --interval");

    const res2 = await cli(ctx1, "daemon", "--interval", "0");
    expect(res2.code).toBe(1);
    expect(res2.err).toContain("invalid --interval");

    const res3 = await cli(ctx1, "daemon", "--interval=-1");
    expect(res3.code).toBe(1);
    expect(res3.err).toContain("invalid --interval");

    const res4 = await cli(ctx1, "daemon", "--interval", "notanumber");
    expect(res4.code).toBe(1);
    expect(res4.err).toContain("invalid --interval");

    // Interval >= 5 accepted
    const res5 = await cli(ctx1, "daemon", "--once", "--interval", "5");
    expect(res5.code).toBe(0);

    // Default interval is 30: verify by spawning daemon without --interval, sending SIGTERM during wait
    const defaultProc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "daemon"], {
      cwd: ctx1.root,
      env: { ...process.env, TMPDIR: ctx1.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const pidPathDefault = join(ctx1.root, ".factory", "daemon.pid");
    for (let i = 0; i < 50; i++) {
      if (existsSync(pidPathDefault) && readFileSync(pidPathDefault, "utf8").trim() !== "") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(pidPathDefault)).toBe(true);
    // After 1 second, daemon should still be running because default interval is 30s (not exiting or immediately looping)
    await new Promise((r) => setTimeout(r, 1000));
    const stDefault = JSON.parse((await cli(ctx1, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(stDefault.running).toBe(true);
    expect(stDefault.ticks).toBe(1);
    defaultProc.kill("SIGTERM");
    expect(await defaultProc.exited).toBe(0);
    expect(existsSync(pidPathDefault)).toBe(false);

    // 2. a worker loop that throws is recorded in daemon.json errors and the tick continues
    const ctx2 = mkCtx();
    const validDraft2 = draft(ctx2, (d) => {
      d.adapters = {
        "pi-build": { mode: "run", model: "copilot/gpt-4o", worker_cmd: "bash -c echo" },
      };
      (d.roles as Array<{ id: string; adapter?: string }>).forEach((r) => {
        if (r.id === "engineer") r.adapter = "pi-build";
      });
    });
    await cli(ctx2, "init", "--from", validDraft2);

    const planFile2 = writePlan(ctx2, "plan.yaml");
    const planRes2 = await cli(ctx2, "plan", "add", planFile2);
    expect(planRes2.code).toBe(0);
    const planId2 = (JSON.parse(planRes2.out) as { plan_id: string }).plan_id;
    await cli(ctx2, "approve", planId2);

    // Corrupt plan file after approval so runLoop rejects with PLAN_CHANGED_SINCE_APPROVAL
    const planPath2 = join(ctx2.root, ".factory", "plans", `${planId2}.yaml`);
    writeFileSync(planPath2, "corrupted edit after approval\n");

    // Daemon does not throw, finishes tick
    const resLoop = await cli(ctx2, "daemon", "--once");
    expect(resLoop.code).toBe(0);

    const hb2 = readDaemonHeartbeat(ctx2);
    expect(hb2?.last_tick.errors.length).toBeGreaterThan(0);
    expect(hb2?.last_tick.errors[0]?.step).toBe("workers_produce");
    expect(hb2?.last_tick.errors[0]?.code).toBe("PLAN_CHANGED_SINCE_APPROVAL");

    // 3. SIGTERM during a tick finishes the tick, removes daemon.pid and exits 0
    const ctx3 = mkCtx();
    const draftPath3 = draft(ctx3, (d) => {
      d.adapters = {
        "slow-build": {
          mode: "run",
          model: "copilot/gpt-4o",
          // Worker writes in-tick marker, sleeps so SIGTERM arrives while tick is actively executing, then writes finished marker
          worker_cmd: `touch "${ctx3.root}/tick-started" && sleep 1 && touch "${ctx3.root}/tick-finished"`,
        },
      };
      (d.roles as Array<{ id: string; adapter?: string }>).forEach((r) => {
        if (r.id === "engineer") r.adapter = "slow-build";
      });
    });
    await cli(ctx3, "init", "--from", draftPath3);

    const planFile3 = writePlan(ctx3, "plan.yaml");
    const planRes3 = await cli(ctx3, "plan", "add", planFile3);
    const planId3 = (JSON.parse(planRes3.out) as { plan_id: string }).plan_id;
    await cli(ctx3, "approve", planId3);

    // Spawn a daemon process in the background with long interval
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "daemon", "--interval", "30"], {
      cwd: ctx3.root,
      env: { ...process.env, TMPDIR: ctx3.root },
      stdout: "pipe",
      stderr: "pipe",
    });

    // Wait until daemon starts and writes daemon.pid
    const pidPath3 = join(ctx3.root, ".factory", "daemon.pid");
    for (let i = 0; i < 50; i++) {
      if (existsSync(pidPath3) && readFileSync(pidPath3, "utf8").trim() !== "") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(pidPath3)).toBe(true);

    // Wait until tick is actively running in the worker
    const tickStartedPath = join(ctx3.root, "tick-started");
    const tickFinishedPath = join(ctx3.root, "tick-finished");
    for (let i = 0; i < 50; i++) {
      if (existsSync(tickStartedPath)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(tickStartedPath)).toBe(true);
    // At this moment, tick is actively executing (tickFinished does not exist yet)
    expect(existsSync(tickFinishedPath)).toBe(false);

    // Send SIGTERM during the active tick
    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);

    // The tick finished executing before exiting
    expect(existsSync(tickFinishedPath)).toBe(true);

    // daemon.pid must be cleaned up
    expect(existsSync(pidPath3)).toBe(false);
  }, 13000);

  test("AC-3: Plan review: an added but unreviewed plan gets plan_reviewed in the tick when plan_review is configured", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx, (d) => {
      d.adapters = {
        "plan-agent": {
          mode: "run",
          model: "copilot/claude-3.5-sonnet",
          worker_cmd: `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"},{"id":"PR-7","score":1,"citation":"plan.yaml:7"},{"id":"PR-8","score":1,"citation":"plan.yaml:8"}],"findings":[]}\nJSON`,
        },
      };
      d.plan_review = { adapter: "plan-agent", required: true };
    });
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    // Plan added with distinct model family
    const planFile = writePlan(ctx, "plan.yaml");
    const prevEfkModel = process.env.EFK_MODEL;
    const prevPiModel = process.env.PI_MODEL;
    let planId = "";
    try {
      process.env.EFK_MODEL = "copilot/gpt-4o";
      delete process.env.PI_MODEL;
      const planRes = await cli(ctx, "plan", "add", planFile);
      expect(planRes.code).toBe(0);
      planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    } finally {
      if (prevEfkModel !== undefined) process.env.EFK_MODEL = prevEfkModel;
      else delete process.env.EFK_MODEL;
      if (prevPiModel !== undefined) process.env.PI_MODEL = prevPiModel;
      else delete process.env.PI_MODEL;
    }

    const boardBefore = replay(readEvents(ctx));
    expect(boardBefore.plans[planId]?.review_verdict).toBeNull();

    // Daemon tick reviews the plan
    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(0);

    const boardAfter = replay(readEvents(ctx));
    expect(boardAfter.plans[planId]?.review_verdict).toBe("pass");
    const reviewEvent = readEvents(ctx).find((e) => e.event === "plan_reviewed" && e.plan_id === planId);
    expect(reviewEvent).toBeDefined();
    expect(reviewEvent?.reviewer_model).toBe("copilot/claude-3.5-sonnet");

    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.last_tick.plan_reviews).toBe(1);
  });

  test("AC-5: daemon skips capped plan reviews with zero review/error counts", async () => {
    const ctx = mkCtx({ model: "copilot/gpt-4o" });
    const draftPath = draft(ctx, (d) => {
      d.adapters = {
        "plan-agent": {
          mode: "run",
          model: "copilot/claude-3.5-sonnet",
          worker_cmd: `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"x"},{"id":"PR-2","score":1,"citation":"x"},{"id":"PR-3","score":1,"citation":"x"},{"id":"PR-4","score":1,"citation":"x"},{"id":"PR-5","score":1,"citation":"x"},{"id":"PR-6","score":1,"citation":"x"},{"id":"PR-7","score":1,"citation":"x"},{"id":"PR-8","score":1,"citation":"x"}],"findings":[{"severity":"blocker","text":"fail"}]}\nJSON`,
        },
      };
      d.plan_review = { adapter: "plan-agent", required: true, max_rounds: 2 };
    });
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx, "plan.yaml", (s) => s.replace("id: p1", "id: pcap")))).code).toBe(0);
    expect((JSON.parse((await cli(ctx, "plan", "review", "pcap")).out) as { verdict: string }).verdict).toBe("fail");
    expect((JSON.parse((await cli(ctx, "plan", "review", "pcap")).out) as { verdict: string }).verdict).toBe("fail");

    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(0);
    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.last_tick.plan_reviews).toBe(0);
    expect(hb?.last_tick.errors).toEqual([]);
  });

});
