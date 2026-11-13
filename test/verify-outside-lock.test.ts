import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { mutate } from "../src/state";

const CLI_PATH = resolve("src/cli.ts");

function runSubprocess(cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    const cp = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: realpathSync(cwd),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    cp.stdout.on("data", (d) => (out += d.toString()));
    cp.stderr.on("data", (d) => (err += d.toString()));
    cp.on("exit", (code) => {
      res({ code: code ?? 1, out, err });
    });
  });
}

function sleepScript(): string {
  return "await new Promise((r) => setTimeout(r, 2000)); process.exit(0);";
}

const PASS = { passed: 3, failed: 0 };
const FAIL = { passed: 3, failed: 1 };
const produce = (ctx: any, run: string, report: { passed: number; failed: number }, diff = "+++ b/src/a.ts\n") => {
  const dir = join(ctx.root, ".factory/artifacts", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify(report));
  writeFileSync(join(dir, "patch.diff"), diff);
  writeFileSync(
    join(ctx.root, ".factory/runs", run, "result.json"),
    JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`] }),
  );
};

// measured p95 3265ms x3
test("AC-1: While a slow L1 check (a fixture script sleeping 2 s) runs inside verify, another process can claim a different task without BOARD_LOCKED; shown by a named test", async () => {
  const ctx = mkCtx({ root: realpathSync(mkCtx().root) });
  const dPath = draft(ctx, (d) => {
    (d.checks as Array<{ id: string; kind: string; command: string; timeout_sec: number; file?: string }>).push({
      id: "slow-check",
      kind: "script",
      command: `${process.execPath} checks/slow-check.ts`,
      file: "checks/slow-check.ts",
      timeout_sec: 10,
    });
  });

  mkdirSync(join(ctx.root, "draft", "checks"), { recursive: true });
  writeFileSync(join(ctx.root, "draft", "checks", "slow-check.ts"), sleepScript());

  await cli(ctx, "init", "--from", dPath);
  mkdirSync(join(ctx.root, "checks"), { recursive: true });
  writeFileSync(join(ctx.root, "checks", "slow-check.ts"), sleepScript());

  // Plan with two tasks: t1 and t2
  const planYaml = `id: p1
tasks:
  - id: t1
    role: engineer
    description: task 1
    checks: [slow-check]
    rubric:
      - { id: R1, criterion: Check 1 }
  - id: t2
    role: engineer
    description: task 2
    checks: []
    rubric:
      - { id: R1, criterion: Check 1 }
`;
  writeFileSync(join(ctx.root, "p.yaml"), planYaml);
  await cli(ctx, "plan", "add", join(ctx.root, "p.yaml"));
  await cli(ctx, "approve", "p1");

  // Claim t1 as engineer
  const claim1 = await cli(ctx, "next", "--role", "engineer", "--json");
  const c1Json = JSON.parse(claim1.out) as { task: string; run_id: string };
  expect(c1Json.task).toBe("p1.t1");

  // Submit t1
  const res1 = join(ctx.root, ".factory", "runs", c1Json.run_id, "result.json");
  writeFileSync(res1, JSON.stringify({ summary: "done", artifacts: [] }));
  const sub1 = await cli(ctx, "submit", c1Json.run_id);
  expect(sub1.code).toBe(0);

  const verdictPath = join(ctx.root, "verdict.json");
  writeFileSync(verdictPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));

  // Start verify on t1 via subprocess so slow-check (synchronous spawnSync) runs in an isolated process
  const verifyPromise = runSubprocess(ctx.root, ["verify", c1Json.run_id, "--verdict", verdictPath]);

  // Wait for the slow check script to start by polling for marker file
  const marker = join(ctx.root, "checks", "slow-check.started");
  const checkScript = `import { writeFileSync } from "node:fs";
writeFileSync("${marker}", "started");
await new Promise((r) => setTimeout(r, 2000));
process.exit(0);
`;
  writeFileSync(join(ctx.root, "checks", "slow-check.ts"), checkScript);

  // Poll until marker file exists (meaning verify has entered the slow check outside lock)
  for (let i = 0; i < 100; i++) {
    if (existsSync(marker)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(existsSync(marker)).toBe(true);

  // Second process claims t2 concurrently without BOARD_LOCKED
  const claim2 = await runSubprocess(ctx.root, ["next", "--role", "engineer", "--json"]);
  expect(claim2.code).toBe(0);
  const c2Json = JSON.parse(claim2.out) as { task: string; run_id: string };
  expect(c2Json.task).toBe("p1.t2");

  const vRes = await verifyPromise;
  expect(vRes.code).toBe(0);
  const vOut = JSON.parse(vRes.out) as { pass: boolean };
  expect(vOut.pass).toBe(true);
}, 10000);

// measured p95 3261ms x3
test("AC-2: If the task changes between the pre-phase and the commit phase (simulated by ending the attempt while the slow check runs), verify throws INVALID_STATE and emits no verified_pass or verified_fail; shown by a named test", async () => {
  const ctx = mkCtx({ root: realpathSync(mkCtx().root) });
  const dPath = draft(ctx, (d) => {
    (d.checks as Array<{ id: string; kind: string; command: string; timeout_sec: number; file?: string }>).push({
      id: "slow-check",
      kind: "script",
      command: `${process.execPath} checks/slow-check.ts`,
      file: "checks/slow-check.ts",
      timeout_sec: 10,
    });
  });

  mkdirSync(join(ctx.root, "draft", "checks"), { recursive: true });
  writeFileSync(join(ctx.root, "draft", "checks", "slow-check.ts"), sleepScript());

  await cli(ctx, "init", "--from", dPath);
  mkdirSync(join(ctx.root, "checks"), { recursive: true });
  writeFileSync(join(ctx.root, "checks", "slow-check.ts"), sleepScript());

  const planYaml = `id: p1
tasks:
  - id: t1
    role: engineer
    description: task 1
    checks: [slow-check]
    rubric:
      - { id: R1, criterion: Check 1 }
`;
  writeFileSync(join(ctx.root, "p.yaml"), planYaml);
  await cli(ctx, "plan", "add", join(ctx.root, "p.yaml"));
  await cli(ctx, "approve", "p1");

  const claim1 = await cli(ctx, "next", "--role", "engineer", "--json");
  const c1Json = JSON.parse(claim1.out) as { task: string; run_id: string };
  expect(c1Json.task).toBe("p1.t1");

  const res1 = join(ctx.root, ".factory", "runs", c1Json.run_id, "result.json");
  writeFileSync(res1, JSON.stringify({ summary: "done", artifacts: [] }));
  const sub1 = await cli(ctx, "submit", c1Json.run_id);
  expect(sub1.code).toBe(0);

  const verdictPath = join(ctx.root, "verdict.json");
  writeFileSync(verdictPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));

  // Start verify on t1 in a background process
  const verifyPromise = runSubprocess(ctx.root, ["verify", c1Json.run_id, "--verdict", verdictPath]);

  // While slow check runs in background process, modify task state (simulate ending the attempt or changing task)
  await new Promise((r) => setTimeout(r, 600));

  mutate(ctx, (tx) => {
    const t = tx.board().tasks["p1.t1"]!;
    tx.emit({
      event: "CLAIM_EXPIRED",
      task_id: t.task_id,
      plan_id: t.plan_id,
      run_id: t.run_id,
      lineage_id: t.lineage_id,
      role: t.role,
      tier: t.tier,
      attempt: t.attempt,
      error_code: "CLAIM_EXPIRED",
      status: "queued",
    });
  });

  const vRes = await verifyPromise;
  expect(vRes.code).toBe(1);
  expect(errCode(vRes)).toBe("INVALID_STATE");

  const events = readEvents(ctx);
  const verifiedEvents = events.filter((e) => e.event === "verified_pass" || e.event === "verified_fail");
  expect(verifiedEvents).toHaveLength(0);
}, 10000);

test("AC-3: verify emits the same events and verdict.json content as before for one pass and one fail case; shown by a named test", async () => {
  // Case A: pass case
  const ctxA = mkCtx({ root: realpathSync(mkCtx().root) });
  await cli(ctxA, "init", "--from", draft(ctxA));
  await cli(ctxA, "plan", "add", writePlan(ctxA));
  await cli(ctxA, "approve", "p1");

  const claimA = await cli(ctxA, "next", "--role", "engineer", "--json");
  const aJson = JSON.parse(claimA.out) as { run_id: string };

  produce(ctxA, aJson.run_id, PASS);
  await cli(ctxA, "submit", aJson.run_id);

  const verdictPassPath = join(ctxA.root, "verdict-pass.json");
  writeFileSync(verdictPassPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "report.json:1" }] }));

  const vA = await cli(ctxA, "verify", aJson.run_id, "--verdict", verdictPassPath);
  expect(vA.code).toBe(0);
  expect(JSON.parse(vA.out)).toEqual({ pass: true });

  const eventsA = readEvents(ctxA);
  const passEv = eventsA.find((e) => e.event === "verified_pass");
  expect(passEv).toBeDefined();
  expect(passEv?.status).toBe("verified_pass");
  expect(passEv?.gate_status).toBe("pass");

  const verdictJsonA = JSON.parse(readFileSync(join(ctxA.root, ".factory", "runs", aJson.run_id, "verdict.json"), "utf8")) as {
    pass: boolean;
    l1: Array<{ id: string; code: number }>;
    l2: Array<{ id: string; score: number; citation: string }>;
  };
  expect(verdictJsonA.pass).toBe(true);
  expect(verdictJsonA.l1[0]?.id).toBe("tests-pass");
  expect(verdictJsonA.l1[0]?.code).toBe(0);
  expect(verdictJsonA.l2[0]?.id).toBe("R1");
  expect(verdictJsonA.l2[0]?.score).toBe(1);

  // Case B: fail case
  const ctxB = mkCtx({ root: realpathSync(mkCtx().root) });
  await cli(ctxB, "init", "--from", draft(ctxB));
  await cli(ctxB, "plan", "add", writePlan(ctxB));
  await cli(ctxB, "approve", "p1");

  const claimB = await cli(ctxB, "next", "--role", "engineer", "--json");
  const bJson = JSON.parse(claimB.out) as { run_id: string };

  produce(ctxB, bJson.run_id, FAIL);
  await cli(ctxB, "submit", bJson.run_id);

  const verdictFailPath = join(ctxB.root, "verdict-fail.json");
  writeFileSync(verdictFailPath, JSON.stringify({ criteria: [{ id: "R1", score: 0, citation: "report.json:1" }] }));

  const vB = await cli(ctxB, "verify", bJson.run_id, "--verdict", verdictFailPath);
  expect(vB.code).toBe(0);
  expect(JSON.parse(vB.out)).toEqual({ pass: false });

  const eventsB = readEvents(ctxB);
  const failEv = eventsB.find((e) => e.event === "verified_fail");
  expect(failEv).toBeDefined();
  expect(failEv?.status).toBe("verified_fail");
  expect(failEv?.gate_status).toBe("fail");

  const requeuedEv = eventsB.find((e) => e.event === "requeued");
  expect(requeuedEv).toBeDefined();
  expect(requeuedEv?.status).toBe("queued");

  const verdictJsonB = JSON.parse(readFileSync(join(ctxB.root, ".factory", "runs", bJson.run_id, "verdict.json"), "utf8")) as {
    pass: boolean;
    l1: Array<{ id: string; code: number }>;
    l2: Array<{ id: string; score: number; citation: string }>;
  };
  expect(verdictJsonB.pass).toBe(false);
  expect(verdictJsonB.l1[0]?.id).toBe("tests-pass");
  expect(verdictJsonB.l1[0]?.code).toBe(1);
  expect(verdictJsonB.l2[0]?.id).toBe("R1");
  expect(verdictJsonB.l2[0]?.score).toBe(0);
}, 20000);
