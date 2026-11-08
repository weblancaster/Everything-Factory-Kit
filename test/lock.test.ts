import { expect, test } from "bun:test";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, thisHost } from "../src/lock";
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
}, 20000);
