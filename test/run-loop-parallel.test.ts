import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replay } from "../src/replay";
import { readEvents } from "../src/events";
import type { Ctx } from "../src/ctx";
import { cli, errCode, FIXTURES, mkCtx } from "./helpers";

type Obj = Record<string, unknown>;
const writer = (d: Obj) => (d.roles as Obj[]).find((r) => r.id === "writer") as Obj;

async function setupFactory(ctx: Ctx, workerCmd: string, taskCount: number, mod: (d: Obj) => void = () => {}) {
  const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
  d.adapters = { stub: { mode: "run", worker_cmd: workerCmd } };
  writer(d).adapter = "stub";
  (d.budgets as Obj).max_active_runs = 8;
  mod(d);

  const dir = join(ctx.root, "draft");
  mkdirSync(dir, { recursive: true });
  cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
  const draftPath = join(dir, "draft.json");
  writeFileSync(draftPath, JSON.stringify(d));
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

  const tasks = Array.from({ length: taskCount }, (_x, i) =>
    `  - id: t${i + 1}\n    role: writer\n    description: write post\n    checks: [post-lint]\n    rubric:\n      - { id: R1, criterion: c }`,
  ).join("\n");
  const planPath = join(ctx.root, "plan.yaml");
  writeFileSync(planPath, `id: s1\ntier: AUTO\ntasks:\n${tasks}\n`);
  expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
  expect((await cli(ctx, "approve", "s1")).code).toBe(0);
}

const postWorker = `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf '%s' "$EFK_RUN_ID" > $d/post.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}' "$EFK_RUN_ID" > $EFK_RUN_DIR/result.json`;

describe("run-loop --parallel", () => {
  test("validates --parallel as integer 1..8", async () => {
    const ctx = mkCtx();
    await setupFactory(ctx, postWorker, 1);

    expect(errCode(await cli(ctx, "run-loop", "--role", "writer", "--parallel", "0"))).toBe("USAGE");
    expect(errCode(await cli(ctx, "run-loop", "--role", "writer", "--parallel", "9"))).toBe("USAGE");
    expect(errCode(await cli(ctx, "run-loop", "--role", "writer", "--parallel", "2.5"))).toBe("USAGE");
    expect(errCode(await cli(ctx, "run-loop", "--role", "writer", "--parallel", "abc"))).toBe("USAGE");
  });

  test("--once runs at most one task per slot", async () => {
    const ctx = mkCtx();
    await setupFactory(ctx, postWorker, 3);

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--parallel", "2", "--once")).out) as { runs: { outcome: string }[] };
    expect(out.runs).toHaveLength(2);
    expect(out.runs.every((r) => r.outcome === "submitted")).toBe(true);

    const board = replay(readEvents(ctx));
    const statuses = Object.values(board.tasks).map((t) => t.status).sort();
    expect(statuses).toEqual(["queued", "submitted", "submitted"]);
  });

  test("MAX_ACTIVE_RUNS waits while another slot is busy", async () => {
    const ctx = mkCtx();
    await setupFactory(
      ctx,
      `sleep 1; ${postWorker}`,
      2,
      (d) => {
        (d.budgets as Obj).max_active_runs = 1;
      },
    );

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--parallel", "2", "--once")).out) as { runs: { outcome: string }[] };
    expect(out.runs).toHaveLength(2);
    expect(out.runs.every((r) => r.outcome === "submitted")).toBe(true);
  }, 15000);

  test("parallel slots keep per-run actor.session and isolated env", async () => {
    process.env.PARALLEL_SECRET = "hidden";
    try {
      const ctx = mkCtx();
      await setupFactory(
        ctx,
        `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf '%s|%s|%s' "$EFK_RUN_ID" "$EFK_SESSION" "$PARALLEL_SECRET" > $d/env.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/env.txt"]}' "$EFK_RUN_ID" > $EFK_RUN_DIR/result.json`,
        2,
        (d) => {
          writer(d).env_allow = ["PATH"];
        },
      );

      const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--parallel", "2", "--once")).out) as { runs: { run_id: string }[] };
      expect(out.runs).toHaveLength(2);

      for (const run of out.runs) {
        const envTxt = readFileSync(join(ctx.root, ".factory", "artifacts", run.run_id, "env.txt"), "utf8");
        expect(envTxt).toBe(`${run.run_id}|${run.run_id}|`);
        const events = readEvents(ctx).filter((e) => e.run_id === run.run_id && (e.event === "claimed" || e.event === "submitted"));
        expect(events.map((e) => e.actor?.session)).toEqual([run.run_id, run.run_id]);
      }
    } finally {
      delete process.env.PARALLEL_SECRET;
    }
  });
});
