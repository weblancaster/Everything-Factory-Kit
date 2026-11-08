import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readEvents } from "../src/events";
import { cli, errCode, mkCtx } from "./helpers";

function installV1Fixture(root: string) {
  const from = join(import.meta.dir, "fixtures", "v1");
  mkdirSync(join(root, ".factory", "plans"), { recursive: true });
  cpSync(join(from, "events.jsonl"), join(root, ".factory", "events.jsonl"));
  cpSync(join(from, "approvals.json"), join(root, ".factory", "approvals.json"));
  cpSync(join(from, "plans", "p1.yaml"), join(root, ".factory", "plans", "p1.yaml"));
}

describe("migrate + v1 compatibility", () => {
  test("AC-7: migrate preserves task state, is idempotent, creates backup, and records approvals mismatch as plan_revised", async () => {
    const ctx = mkCtx();
    installV1Fixture(ctx.root);

    const pre = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; run_id: string | null; tier: string }> };
    const m1 = await cli(ctx, "migrate");
    expect(m1.code).toBe(0);
    const out1 = JSON.parse(m1.out) as { ok: boolean; backup?: string };
    expect(out1.ok).toBe(true);
    expect(typeof out1.backup).toBe("string");
    expect(existsSync(join(ctx.root, out1.backup!))).toBe(true);

    const post = JSON.parse(readFileSync(join(ctx.root, ".factory", "board.json"), "utf8")) as { tasks: Record<string, { status: string; attempt: number; run_id: string | null; tier: string }> };
    expect(post.tasks["p1.build"]).toEqual(pre.tasks["p1.build"]);

    const m2 = await cli(ctx, "migrate");
    expect(m2.code).toBe(0);
    expect((JSON.parse(m2.out) as { noop?: boolean }).noop).toBe(true);

    const events = readEvents(ctx);
    expect(events.some((e) => e.event === "plan_revised" && e.plan_id === "p1")).toBe(true);
  });

  test("AC-8: v1 board is read-only but mutating commands refuse until migrate", async () => {
    const ctx = mkCtx();
    installV1Fixture(ctx.root);

    expect((await cli(ctx, "board")).code).toBe(0);

    const mutate = await cli(ctx, "next", "--role", "engineer");
    expect(errCode(mutate)).toBe("LOG_NEEDS_MIGRATE");
  });

  test("AC-12: lint, typecheck, targeted bun test, and build commands exit 0", () => {
    const root = join(import.meta.dir, "..");
    const cmds: [string, string[]][] = [
      ["bun", ["run", "lint"]],
      ["bun", ["run", "typecheck"]],
      ["bun", ["test", "test/lock.test.ts"]],
      ["bun", ["run", "build"]],
    ];
    for (const [bin, args] of cmds) {
      const r = spawnSync(bin, args, { cwd: root, encoding: "utf8", timeout: 600000 });
      if (r.status !== 0) {
        throw new Error(`command failed: ${bin} ${args.join(" ")}\n${r.stdout}\n${r.stderr}`);
      }
      expect(r.status).toBe(0);
    }

    expect(readFileSync(join(root, "package.json"), "utf8")).toContain("\"build\"");
  }, 1200000);
});
