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

    // Daemon pid file was removed after exit
    expect(readDaemonPid(ctx)).toBeNull();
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

    // Explicitly set tier to FOUNDER
    const planFile = writePlan(ctx, "plan.yaml", (s) => s.replace("tier: AUTO", "tier: FOUNDER"));
    const planRes = await cli(ctx, "plan", "add", planFile);
    const planId = (JSON.parse(planRes.out) as { plan_id: string }).plan_id;
    await cli(ctx, "approve", planId);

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

    const res = await cli(ctx, "daemon", "--once");
    expect(res.code).toBe(0);

    const board = replay(readEvents(ctx));
    // Must be verified_pass, but NOT released
    expect(board.tasks[`${planId}.build`]?.status).toBe("verified_pass");
    expect(board.tasks[`${planId}.build`]?.tier).toBe("FOUNDER");

    const hb = readDaemonHeartbeat(ctx);
    expect(hb?.last_tick.releases).toBe(0);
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

});
