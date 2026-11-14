import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { appendFileSync } from "node:fs";
import { pruneRuns, pruneRunsForCtx } from "../src/prune-runs";
import { validateConfig } from "../src/config";
import { fpath } from "../src/ctx";
import { cli, env, FIXTURES, mkCtx } from "./helpers";

const age = (p: string, days: number) => {
  const t = new Date(Date.now() - days * 864e5);
  utimesSync(p, t, t);
};
function mkRuns(ctx = mkCtx()) {
  const dir = fpath(ctx, "runs");
  for (const [n, d] of [["old", 7], ["new", 5], ["kept", 7]] as const) {
    mkdirSync(join(dir, n), { recursive: true });
    age(join(dir, n), d);
  }
  return { ctx, dir };
}

describe("pruneRuns", () => {
  test("removes folders older than N days, keeps newer and kept ids", () => {
    const { dir } = mkRuns();
    expect(pruneRuns(dir, { olderThanDays: 6, keep: new Set(["kept"]) })).toEqual(["old"]);
    expect(existsSync(join(dir, "old"))).toBe(false);
    expect(existsSync(join(dir, "new"))).toBe(true);
    expect(existsSync(join(dir, "kept"))).toBe(true);
  });
  test("dryRun removes nothing but reports names", () => {
    const { dir } = mkRuns();
    expect(pruneRuns(dir, { olderThanDays: 6, keep: new Set(), dryRun: true })).toEqual(["kept", "old"]);
    expect(existsSync(join(dir, "old"))).toBe(true);
  });
  test("missing dir returns empty", () => {
    expect(pruneRuns(join(mkCtx().root, "nope"), { olderThanDays: 6, keep: new Set() })).toEqual([]);
  });
});

describe("pruneRunsForCtx", () => {
  test("keeps every attempt dir of an unfinished task, prunes released tasks", () => {
    const ctx = mkCtx();
    const dir = fpath(ctx, "runs");
    const evs = [
      env(1, "task_queued", { task_id: "T", plan_id: "p", role: "engineer" }),
      env(2, "claimed", { task_id: "T", status: "claimed", attempt: 2, run_id: "T-a2" }),
      env(3, "task_queued", { task_id: "X", plan_id: "p", role: "engineer" }),
      env(4, "released", { task_id: "X", status: "released", attempt: 1, run_id: "X-a1" }),
    ];
    mkdirSync(join(ctx.root, ".factory"), { recursive: true });
    appendFileSync(join(ctx.root, ".factory/events.jsonl"), evs.map((e) => `${JSON.stringify(e)}\n`).join(""));
    for (const n of ["T-a1", "T-a2", "X-a1"]) {
      mkdirSync(join(dir, n), { recursive: true });
      age(join(dir, n), 7);
    }
    expect(pruneRunsForCtx(ctx, { days: 6 })).toEqual(["X-a1"]);
    expect(existsSync(join(dir, "T-a1"))).toBe(true);
    expect(existsSync(join(dir, "T-a2"))).toBe(true);
  });
});

describe("runs.retention_days config", () => {
  const base = () => Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Record<string, unknown>;
  test("omitted means 6; 0 disables; negative or non-integer is CONFIG_INVALID", () => {
    expect(validateConfig(base()).config?.runs.retention_days).toBe(6);
    expect(validateConfig({ ...base(), runs: { retention_days: 0 } }).config?.runs.retention_days).toBe(0);
    expect(validateConfig({ ...base(), runs: { retention_days: 3 } }).config?.runs.retention_days).toBe(3);
    for (const bad of [-1, 1.5, "x"]) {
      const r = validateConfig({ ...base(), runs: { retention_days: bad } });
      expect(r.problems.some((p) => p.code === "CONFIG_INVALID")).toBe(true);
    }
  });
});

describe("efk runs prune", () => {
  test("--dry-run removes nothing; real run prunes and prints names as JSON", async () => {
    const { ctx, dir } = mkRuns();
    const dry = await cli(ctx, "runs", "prune", "--days", "6", "--dry-run");
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out).removed).toEqual(["kept", "old"]);
    expect(existsSync(join(dir, "old"))).toBe(true);
    const real = await cli(ctx, "runs", "prune", "--days", "6");
    expect(JSON.parse(real.out).removed).toEqual(["kept", "old"]);
    expect(existsSync(join(dir, "old"))).toBe(false);
    expect(existsSync(join(dir, "new"))).toBe(true);
  });
});
