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
  test("single tick advances plan review, workers and auto release", async () => {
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

    // Run daemon with --once
    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({ ok: true });

    // Check heartbeat
    const hb = readDaemonHeartbeat(ctx);
    expect(hb).not.toBeNull();
    expect(hb!.ticks).toBe(1);
    expect(hb!.last_tick.runs).toBeGreaterThanOrEqual(1);
    expect(hb!.last_tick.releases).toBe(1);

    // Task is now released!
    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.build`]?.status).toBe("released");

    // Check emitted events during the daemon run: daemon emitted task advancement events, never human verbs (approve, unblock, unlock)
    const daemonEvents = readEvents(ctx).slice(eventsBeforeDaemon);
    const forbiddenHumanEvents = new Set(["plan_approved", "unblocked", "lock_forced", "role_prompt_approved"]);
    for (const ev of daemonEvents) {
      expect(forbiddenHumanEvents.has(ev.event)).toBe(false);
    }
  });

  test("daemon refuses human actor via EFK_ACTOR", async () => {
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

  test("single instance: live pid raises DAEMON_RUNNING, dead pid is replaced", async () => {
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

  test("never auto-releases HUMAN or FOUNDER tiers", async () => {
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

    // Tick 1 processes first task (p1.build)
    const res1 = await cli(ctx, "daemon", "--once");
    expect(res1.code).toBe(0);

    // Tick 2 processes second task (p2.build)
    const res2 = await cli(ctx, "daemon", "--once");
    expect(res2.code).toBe(0);

    const board = replay(readEvents(ctx));
    // Both must be verified_pass, but NOT released
    expect(board.tasks[`${planId1}.build`]?.status).toBe("verified_pass");
    expect(board.tasks[`${planId1}.build`]?.tier).toBe("HUMAN");
    expect(board.tasks[`${planId2}.build`]?.status).toBe("verified_pass");
    expect(board.tasks[`${planId2}.build`]?.tier).toBe("FOUNDER");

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

  test("efk daemon status returns json status and running boolean", async () => {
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

    // When daemon pid is alive
    const pidPath = join(ctx.root, ".factory", "daemon.pid");
    writeFileSync(pidPath, `${process.pid}\n`);
    const st3 = JSON.parse((await cli(ctx, "daemon", "status")).out) as ReturnType<typeof daemonStatus>;
    expect(st3.running).toBe(true);
    expect(st3.pid).toBe(process.pid);
    if (existsSync(pidPath)) writeFileSync(pidPath, "");
  });

  test("watch model includes daemon block and view reflects heartbeat", async () => {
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

  test("unhandled rejection during tick is recorded in last_tick.errors", async () => {
    const ctx = mkCtx();
    const validDraft = draft(ctx, (d) => {
      d.adapters = {
        "pi-build": { mode: "run", model: "copilot/gpt-4o", worker_cmd: "bash -c echo" },
      };
      (d.roles as Array<{ id: string; adapter?: string }>).forEach((r) => {
        if (r.id === "engineer") r.adapter = "pi-build";
      });
    });
    await cli(ctx, "init", "--from", validDraft);

    const planFile = writePlan(ctx, "plan.yaml");
    const planRes = await cli(ctx, "plan", "add", planFile);
    expect(planRes.code).toBe(0);
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

    // Corrupt plan file after approval so runLoop rejects with PLAN_CHANGED_SINCE_APPROVAL
    const planPath = join(ctx.root, ".factory", "plans", `${planId}.yaml`);
    writeFileSync(planPath, "corrupted edit after approval\n");

    // Daemon does not throw, finishes tick
    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(0);

    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.last_tick.errors.length).toBeGreaterThan(0);
    expect(hb?.last_tick.errors[0]?.step).toBe("workers_produce");
    expect(hb?.last_tick.errors[0]?.code).toBe("PLAN_CHANGED_SINCE_APPROVAL");
  });

  test("plan review step advances unreviewed plan and emits plan_reviewed event", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx, (d) => {
      d.adapters = {
        "plan-agent": {
          mode: "run",
          model: "copilot/claude-3.5-sonnet",
          worker_cmd: `cat > {run_dir}/plan-review.json <<'JSON'\n{"criteria":[{"id":"PR-1","score":1,"citation":"plan.yaml:1"},{"id":"PR-2","score":1,"citation":"plan.yaml:2"},{"id":"PR-3","score":1,"citation":"plan.yaml:3"},{"id":"PR-4","score":1,"citation":"plan.yaml:4"},{"id":"PR-5","score":1,"citation":"plan.yaml:5"},{"id":"PR-6","score":1,"citation":"plan.yaml:6"}],"findings":[]}\nJSON`,
        },
      };
      d.plan_review = { adapter: "plan-agent", required: true };
    });
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    // Plan added with distinct model family
    const planFile = writePlan(ctx, "plan.yaml");
    const prevEfkModel = process.env.EFK_MODEL;
    let planId = "";
    try {
      process.env.EFK_MODEL = "copilot/gpt-4o";
      const planRes = await cli(ctx, "plan", "add", planFile);
      expect(planRes.code).toBe(0);
      planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    } finally {
      if (prevEfkModel !== undefined) process.env.EFK_MODEL = prevEfkModel;
      else delete process.env.EFK_MODEL;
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

  test("interval validation enforces minimum 5 seconds", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    const res1 = await cli(ctx, "daemon", "--interval", "4");
    expect(res1.code).toBe(1);
    expect(res1.err).toContain("invalid --interval");

    const res2 = await cli(ctx, "daemon", "--interval", "0");
    expect(res2.code).toBe(1);
    expect(res2.err).toContain("invalid --interval");

    const res3 = await cli(ctx, "daemon", "--interval=-1");
    expect(res3.code).toBe(1);
    expect(res3.err).toContain("invalid --interval");

    const res4 = await cli(ctx, "daemon", "--interval", "notanumber");
    expect(res4.code).toBe(1);
    expect(res4.err).toContain("invalid --interval");

    // Interval >= 5 accepted
    const res5 = await cli(ctx, "daemon", "--once", "--interval", "5");
    expect(res5.code).toBe(0);
  });

  test("SIGTERM finishes active tick, removes pid file and exits 0", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    // Spawn a daemon process in the background with long interval
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "daemon", "--interval", "30"], {
      cwd: ctx.root,
      env: { ...process.env, TMPDIR: ctx.root },
      stdout: "pipe",
      stderr: "pipe",
    });

    // Wait until daemon starts and writes daemon.pid
    const pidPath = join(ctx.root, ".factory", "daemon.pid");
    for (let i = 0; i < 50; i++) {
      if (existsSync(pidPath) && readFileSync(pidPath, "utf8").trim() !== "") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(pidPath)).toBe(true);

    // Send SIGTERM
    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);

    // daemon.pid must be cleaned up
    expect(existsSync(pidPath)).toBe(false);
  });

});
