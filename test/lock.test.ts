import { expect, test } from "bun:test";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, parseLockWaitMs, thisHost } from "../src/lock";
import { readEvents } from "../src/events";
import { cli, draft, errCode, mkCtx } from "./helpers";

test("AC-6: foreign lock blocks, force unlock emits LOCK_FORCED, local live pid is protected, lock file is non-empty", async () => {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));

  const lockPath = join(ctx.root, ".factory", "lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: "foreign-host", started_at: new Date().toISOString() }));

  const plan = join(ctx.root, "p.yaml");
  writeFileSync(plan, "id: p1\ntasks:\n  - { id: t1, role: engineer }\n");
  const blocked = await cli(ctx, "plan", "add", plan);
  expect(errCode(blocked)).toBe("BOARD_LOCKED");

  const unlocked = await cli(ctx, "unlock", "--force");
  expect(unlocked.code).toBe(0);
  expect(readEvents(ctx).some((e) => e.event === "LOCK_FORCED")).toBe(true);

  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: thisHost(), started_at: new Date().toISOString() }));
  const held = await cli(ctx, "unlock", "--force");
  expect(errCode(held)).toBe("LOCK_HELD_LOCALLY");

  if (existsSync(lockPath)) unlinkSync(lockPath);
  const l = acquireLock(ctx);
  try {
    expect(statSync(lockPath).size).toBeGreaterThan(0);
  } finally {
    l.release();
  }
}, 45000);

test("AC-4: acquireLock honours EFK_LOCK_WAIT_MS, and values below 1000 or above 300000 are clamped to that range", async () => {
  // Test parseLockWaitMs clamping and defaulting
  expect(parseLockWaitMs()).toBe(30000);
  expect(parseLockWaitMs("")).toBe(30000);
  expect(parseLockWaitMs("not-a-number")).toBe(30000);
  expect(parseLockWaitMs("5000")).toBe(5000);
  expect(parseLockWaitMs("500")).toBe(1000); // clamped min
  expect(parseLockWaitMs("-100")).toBe(1000); // clamped min
  expect(parseLockWaitMs("0")).toBe(1000); // clamped min
  expect(parseLockWaitMs("500000")).toBe(300000); // clamped max
  expect(parseLockWaitMs("300001")).toBe(300000); // clamped max

  // Test that acquireLock times out respecting EFK_LOCK_WAIT_MS
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  const lockPath = join(ctx.root, ".factory", "lock");
  // Set up foreign lock so acquireLock cannot recover it and must wait for deadline
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, host: "foreign-host", started_at: new Date().toISOString() }));

  const origEnv = process.env.EFK_LOCK_WAIT_MS;
  try {
    process.env.EFK_LOCK_WAIT_MS = "1000";
    const start = Date.now();
    let threw = false;
    try {
      acquireLock(ctx);
    } catch (e: any) {
      threw = true;
      expect(e.code).toBe("BOARD_LOCKED");
    }
    const elapsed = Date.now() - start;
    expect(threw).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4000);
  } finally {
    if (origEnv !== undefined) process.env.EFK_LOCK_WAIT_MS = origEnv;
    else delete process.env.EFK_LOCK_WAIT_MS;
    if (existsSync(lockPath)) unlinkSync(lockPath);
  }
});
