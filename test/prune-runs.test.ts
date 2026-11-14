import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { pruneRuns } from "../src/prune-runs";
import { validateConfig } from "../src/config";
import { fpath } from "../src/ctx";
import { cli, FIXTURES, mkCtx } from "./helpers";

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
