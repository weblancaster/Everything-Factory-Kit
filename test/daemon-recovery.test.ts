import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { daemonPauseConfirm, readDaemonHeartbeat, writeDaemonHeartbeat, type DaemonHeartbeat } from "../src/commands/daemon";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { cli, draft, errCode, mkCtx } from "./helpers";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

function makeClock(startIso: string): { now: () => Date; advanceSec: (sec: number) => void; advanceDays: (days: number) => void } {
  let nowMs = Date.parse(startIso);
  return {
    now: () => new Date(nowMs),
    advanceSec: (sec: number) => { nowMs += sec * 1000; },
    advanceDays: (days: number) => { nowMs += days * 24 * 60 * 60 * 1000; },
  };
}

function writePlanWithTasks(root: string, planId: string, count: number): string {
  const tasks = Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return [
      `  - id: t${n}`,
      "    role: engineer",
      `    description: task ${n}`,
      "    checks: [tests-pass]",
      "    rubric:",
      `      - { id: R${n}, criterion: Task ${n} done. }`,
    ].join("\n");
  }).join("\n");
  const path = join(root, `${planId}.yaml`);
  writeFileSync(path, [`id: ${planId}`, "tier: AUTO", "tasks:", tasks, ""].join("\n"));
  return path;
}

function writeProducerResult(root: string, runId: string, costUsd?: number): void {
  const adir = join(root, ".factory", "artifacts", runId);
  mkdirSync(adir, { recursive: true });
  writeFileSync(join(adir, "test-report.json"), JSON.stringify({ passed: 1, failed: 0 }));
  writeFileSync(join(adir, "patch.diff"), "+++ b/src/a.ts\n");
  const result: Record<string, unknown> = {
    summary: "ok",
    artifacts: [
      `.factory/artifacts/${runId}/test-report.json`,
      `.factory/artifacts/${runId}/patch.diff`,
    ],
  };
  if (costUsd !== undefined) {
    result.usage = { input_tokens: 1, output_tokens: 1, cost_usd: costUsd, source: "self" };
  }
  writeFileSync(join(root, ".factory", "runs", runId, "result.json"), JSON.stringify(result));
}

async function initFactoryWithWorker(
  workerScript: string,
  opts: {
    now: () => Date;
    approval?: "tty" | "chat";
    dailyUsd?: number;
    weeklyUsd?: number;
    planReview?: boolean;
  } = { now: () => new Date() },
) {
  const ctx = mkCtx({ now: opts.now });
  const draftPath = draft(ctx, (d) => {
    d.approval = opts.approval ?? "chat";
    d.adapters = {
      worker: { mode: "run", model: "m", worker_cmd: workerScript },
      ...(opts.planReview ? { reviewer: { mode: "run", model: "m2", worker_cmd: "bash -lc 'exit 1'" } } : {}),
    };
    const roles = d.roles as Array<{ id: string; adapter?: string }>;
    for (const r of roles) {
      if (r.id === "engineer") r.adapter = "worker";
    }
    const budgets = (d.budgets as Record<string, unknown>) ?? {};
    if (opts.dailyUsd !== undefined) budgets.daily_usd = opts.dailyUsd;
    if (opts.weeklyUsd !== undefined) budgets.weekly_usd = opts.weeklyUsd;
    d.budgets = budgets;
    if (opts.planReview) d.plan_review = { adapter: "reviewer", required: false };
  });
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
  return ctx;
}

async function approvePlan(ctx: ReturnType<typeof mkCtx>, planPath: string): Promise<string> {
  const add = await cli(ctx, "plan", "add", planPath);
  expect(add.code).toBe(0);
  const planId = (JSON.parse(add.out) as { plan_id: string }).plan_id;
  expect((await cli(ctx, "approve", planId, "--by-chat", "--quote", "yes", "--confirm", (JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { id: string; confirm: string }[] }).items.find((x) => x.id === planId)!.confirm)).code).toBe(0);
  return planId;
}

describe("daemon self-recovery + budgets (self-58)", () => {
  test("AC-1: Backoff grows 60/120/240s after failing ticks and resets after a successful run", async () => {
    const clock = makeClock("2026-01-05T09:00:00.000Z");
    const ctx = mkCtx({ now: clock.now });
    const stateFile = join(ctx.root, "counter.txt");
    const workerScript = join(ctx.root, "worker.sh");
    writeFileSync(workerScript, `#!/bin/bash
n=$(cat "${stateFile}" 2>/dev/null || echo 0)
n=$((n+1))
echo "$n" > "${stateFile}"
if [ "$n" -le 3 ]; then
  exit 0
fi
dir="$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID"
mkdir -p "$dir"
cat << 'EOF' > "$dir/test-report.json"
{"passed":1,"failed":0}
EOF
echo "+++ b/src/a.ts" > "$dir/patch.diff"
cat << EOF > "$EFK_RUN_DIR/result.json"
{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}
EOF
`, { mode: 0o755 });
    const draftPath = draft(ctx, (d) => {
      d.approval = "chat";
      d.adapters = { worker: { mode: "run", model: "m", worker_cmd: workerScript } };
      const roles = d.roles as Array<{ id: string; adapter?: string }>;
      for (const r of roles) if (r.id === "engineer") r.adapter = "worker";
    });
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    await approvePlan(ctx, writePlanWithTasks(ctx.root, "p1", 4));

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer!.failures).toBe(1);

    clock.advanceSec(59);
    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.last_tick.runs).toBe(0);

    clock.advanceSec(1);
    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer!.failures).toBe(2);

    clock.advanceSec(119);
    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.last_tick.runs).toBe(0);

    clock.advanceSec(1);
    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer!.failures).toBe(3);

    clock.advanceSec(239);
    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.last_tick.runs).toBe(0);

    clock.advanceSec(1);
    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer).toEqual({ failures: 0, next_at: null, paused: null });
  });

  test("AC-2: Five failing ticks pause the role and efk pending lists a kind paused item", async () => {
    const clock = makeClock("2026-01-05T10:00:00.000Z");
    const worker = "bash -lc 'exit 0'";
    const ctx = await initFactoryWithWorker(worker, { now: clock.now, approval: "chat" });
    await approvePlan(ctx, writePlanWithTasks(ctx.root, "p2", 6));

    for (let i = 1; i <= 5; i += 1) {
      expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
      const hb = readDaemonHeartbeat(ctx)!;
      expect(hb.roles!.engineer!.failures).toBe(i);
      if (i < 5) {
        const nextAt = Date.parse(hb.roles!.engineer!.next_at!);
        clock.advanceSec(Math.ceil((nextAt - clock.now().getTime()) / 1000));
      }
    }

    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer!.paused).toBe("REPEATED_FAILURES");

    clock.advanceSec(7200);
    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.last_tick.runs).toBe(0);

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string; command: string }[] };
    const paused = pending.items.find((x) => x.kind === "paused" && x.id === "engineer");
    expect(paused).toBeDefined();
    expect(paused!.command).toContain("efk daemon resume engineer");
  });

  test("AC-3: daemon resume role/all unpause roles; tty agent is refused; chat without --confirm is refused", async () => {
    const clock = makeClock("2026-01-06T09:00:00.000Z");
    const ctx = await initFactoryWithWorker("bash -lc 'exit 0'", { now: clock.now, approval: "chat" });
    const heartbeat: DaemonHeartbeat = {
      pid: 123,
      started_at: clock.now().toISOString(),
      last_tick_at: clock.now().toISOString(),
      ticks: 1,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
      roles: {
        engineer: { failures: 5, next_at: null, paused: "REPEATED_FAILURES" },
        reviewer: { failures: 5, next_at: null, paused: "REPEATED_FAILURES" },
      },
      paused: null,
      budget_resume: { day_key: null, iso_week_key: null },
    };
    writeDaemonHeartbeat(ctx, heartbeat);
    const confirm = daemonPauseConfirm(heartbeat);

    process.env.EFK_ACTOR = "agent:pi";
    expect(errCode(await cli(ctx, "daemon", "resume", "engineer", "--confirm", confirm))).toBe("APPROVAL_REFUSED");

    expect(errCode(await cli(ctx, "daemon", "resume", "engineer", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");

    expect((await cli(ctx, "daemon", "resume", "engineer", "--by-chat", "--quote", "yes", "--confirm", confirm)).code).toBe(0);
    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.engineer).toEqual({ failures: 0, next_at: null, paused: null });
    expect(hb.roles!.reviewer!.paused).toBe("REPEATED_FAILURES");

    const confirm2 = daemonPauseConfirm(hb);
    expect((await cli(ctx, "daemon", "resume", "all", "--by-chat", "--quote", "yes", "--confirm", confirm2)).code).toBe(0);
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.roles!.reviewer).toEqual({ failures: 0, next_at: null, paused: null });
  });

  test("AC-4: Daily cap pauses workers + plan review, still releases AUTO verified work, appears in pending, and resumes next day", async () => {
    const clock = makeClock("2026-01-07T09:00:00.000Z");
    const worker = "bash -lc 'dir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"; mkdir -p \"$dir\"; echo " + '"{"passed":1,"failed":0}"' + " > \"$dir/test-report.json\"; echo \"+++ b/src/a.ts\" > \"$dir/patch.diff\"; echo " + '"{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}"' + " > \"$EFK_RUN_DIR/result.json\"'";
    const ctx = await initFactoryWithWorker(worker, { now: clock.now, approval: "chat", dailyUsd: 1, planReview: true });
    const planId = await approvePlan(ctx, writePlanWithTasks(ctx.root, "p4", 2));

    const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    writeProducerResult(ctx.root, n.run_id, 1);
    expect((await cli(ctx, "submit", n.run_id)).code).toBe(0);

    const vr = JSON.parse((await cli(ctx, "next", "--role", "reviewer", "--json")).out) as { run_id: string };
    const verdict = join(ctx.root, "verdict.json");
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "test/daemon-recovery.test.ts" }] }));
    expect((await cli(ctx, "verify", vr.run_id, "--verdict", verdict)).code).toBe(0);

    expect((await cli(ctx, "plan", "add", writePlanWithTasks(ctx.root, "p4r1", 1))).code).toBe(0);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBe("BUDGET_EXCEEDED");
    expect(hb.last_tick.plan_reviews).toBe(0);
    expect(hb.last_tick.runs).toBe(0);
    expect(hb.last_tick.releases).toBe(1);

    const board = replay(readEvents(ctx));
    expect(board.tasks[`${planId}.t1`]!.status).toBe("released");
    expect(board.tasks[`${planId}.t2`]!.status).toBe("queued");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    expect(pending.items.some((x) => x.kind === "paused" && x.id === "budget")).toBe(true);

    clock.advanceDays(1);
    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBeNull();
  });

  test("AC-5: Weekly cap pauses daemon and resumes automatically in next ISO week", async () => {
    const clock = makeClock("2026-01-07T11:00:00.000Z");
    const ctx = await initFactoryWithWorker("bash -lc 'exit 0'", { now: clock.now, approval: "chat", weeklyUsd: 1 });
    const planId = await approvePlan(ctx, writePlanWithTasks(ctx.root, "p5", 1));
    const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    writeProducerResult(ctx.root, n.run_id, 1);
    expect((await cli(ctx, "submit", n.run_id)).code).toBe(0);

    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBe("BUDGET_EXCEEDED");

    clock.advanceDays(7);
    expect((await cli(ctx, "daemon", "--once")).code).toBe(0);
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBeNull();
    void planId;
  });

  test("AC-6: daemon resume budget lifts a budget pause for the current window; cap applies again after rollover", async () => {
    const clock = makeClock("2026-01-08T09:00:00.000Z");
    const worker = "bash -lc 'dir=\"$EFK_RUN_DIR/../../artifacts/$EFK_RUN_ID\"; mkdir -p \"$dir\"; echo " + '"{"passed":1,"failed":0}"' + " > \"$dir/test-report.json\"; echo \"+++ b/src/a.ts\" > \"$dir/patch.diff\"; echo " + '"{"summary":"ok","artifacts":[".factory/artifacts/$EFK_RUN_ID/test-report.json",".factory/artifacts/$EFK_RUN_ID/patch.diff"]}"' + " > \"$EFK_RUN_DIR/result.json\"'";
    const ctx = await initFactoryWithWorker(worker, { now: clock.now, approval: "chat", dailyUsd: 1 });
    await approvePlan(ctx, writePlanWithTasks(ctx.root, "p6", 3));

    const runA = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    writeProducerResult(ctx.root, runA.run_id, 1);
    expect((await cli(ctx, "submit", runA.run_id)).code).toBe(0);

    await cli(ctx, "daemon", "--once");
    let hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBe("BUDGET_EXCEEDED");

    const token = daemonPauseConfirm(hb);
    expect((await cli(ctx, "daemon", "resume", "budget", "--by-chat", "--quote", "yes", "--confirm", token)).code).toBe(0);

    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBeNull();

    clock.advanceDays(1);
    const runB = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    writeProducerResult(ctx.root, runB.run_id, 1);
    expect((await cli(ctx, "submit", runB.run_id)).code).toBe(0);

    await cli(ctx, "daemon", "--once");
    hb = readDaemonHeartbeat(ctx)!;
    expect(hb.paused).toBe("BUDGET_EXCEEDED");
  });

  test("AC-7: Config rejects invalid daily/weekly caps", async () => {
    const ctx = mkCtx();
    const bad1 = draft(ctx, (d) => {
      const budgets = (d.budgets as Record<string, unknown>) ?? {};
      budgets.daily_usd = -1;
      d.budgets = budgets;
    });
    expect(errCode(await cli(ctx, "validate", bad1))).toBe("CONFIG_INVALID");

    const bad2 = draft(ctx, (d) => {
      const budgets = (d.budgets as Record<string, unknown>) ?? {};
      budgets.weekly_usd = "x";
      d.budgets = budgets;
    });
    expect(errCode(await cli(ctx, "validate", bad2))).toBe("CONFIG_INVALID");
  });
});
