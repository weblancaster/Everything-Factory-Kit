import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgentsMd } from "../src/render";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { cli, confirmFor, draft, errCode, mkCtx, writePlan } from "./helpers";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

type StartOpts = {
  baselineRed?: "on" | "off";
  checks?: Array<{ id: string; command: string; timeout_sec?: number }>;
  humanTier?: boolean;
  rubricIds?: string[];
};

async function started(opts: StartOpts = {}) {
  const ctx = mkCtx();
  const draftPath = draft(ctx, (d) => {
    if (opts.baselineRed !== undefined) d.verify = { baseline_red: opts.baselineRed };
    if (opts.humanTier) d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
    if (opts.checks) {
      d.checks = opts.checks.map((c) => ({ id: c.id, kind: "script", command: c.command, timeout_sec: c.timeout_sec ?? 1 }));
    }
  });
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

  const rubric = (opts.rubricIds ?? ["R1"]).map((id) => `      - { id: ${id}, criterion: ${id} criterion }`).join("\n");
  const checks = (opts.checks?.map((c) => c.id) ?? ["tests-pass"]).join(", ");
  const planPath = writePlan(
    ctx,
    "plan.yaml",
    (s) => s
      .replace("tier: AUTO", `tier: ${opts.humanTier ? "HUMAN" : "AUTO"}`)
      .replace("checks: [tests-pass]", `checks: [${checks}]`)
      .replace("rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }", `rubric:\n${rubric}`),
  );
  expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  return ctx;
}

async function claim(ctx: ReturnType<typeof mkCtx>): Promise<{ run_id: string; capsule: string }> {
  return JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string; capsule: string };
}

function writeResult(ctx: ReturnType<typeof mkCtx>, run: string, responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }>) {
  const body: Record<string, unknown> = { summary: "done", artifacts: [] };
  if (responses) body.responses = responses;
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify(body));
}

function verdict(ctx: ReturnType<typeof mkCtx>, name: string, criteria: Array<{ id: string; score: number; citation: string }>): string {
  const path = join(ctx.root, `${name}.json`);
  writeFileSync(path, JSON.stringify({ criteria }));
  return path;
}

async function submitAndVerify(
  ctx: ReturnType<typeof mkCtx>,
  run: string,
  criteria: Array<{ id: string; score: number; citation: string }>,
  verdictName: string,
): Promise<void> {
  writeResult(ctx, run);
  expect((await cli(ctx, "submit", run)).code).toBe(0);
  expect((await cli(ctx, "verify", run, "--verdict", verdict(ctx, verdictName, criteria))).code).toBe(0);
}

describe("self-101 baseline red no-attempt", () => {
  test("AC-1: verify.baseline_red off keeps exit 13 counted; second failure blocks like today", async () => {
    const ctx = await started({
      humanTier: true,
      checks: [{ id: "check-13", command: "sh -c 'exit 13'" }],
      rubricIds: ["AC-1"],
    });

    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-1", score: 1, citation: "ok" }], "ac1-a1");

    const e1 = readEvents(ctx).filter((e) => e.run_id === a1.run_id && (e.event === "verified_fail" || e.event === "requeued"));
    expect(e1.map((e) => e.event)).toEqual(["verified_fail", "requeued"]);
    expect(e1.find((e) => e.event === "requeued")?.error_code ?? null).toBeNull();
    expect(e1.find((e) => e.event === "requeued")?.status).toBe("queued");

    const a2 = await claim(ctx);
    writeResult(ctx, a2.run_id, [{ id: "L1:check-13", action: "FIX", note: "retry" }]);
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a2.run_id, "--verdict", verdict(ctx, "ac1-a2", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const last = readEvents(ctx).filter((e) => e.event === "requeued" && e.task_id === "p1.build").at(-1);
    expect(last?.status).toBe("blocked_human");
  });

  test("AC-2: baseline_red on requeues BASELINE_RED and resets attempt budget", async () => {
    const marker = "baseline-marker.txt";
    const ctx = await started({
      baselineRed: "on",
      humanTier: true,
      checks: [{ id: "check-switch", command: `sh -c 'if [ -f ${marker} ]; then exit 1; else exit 13; fi'` }],
      rubricIds: ["AC-2"],
    });

    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-2", score: 0, citation: "no" }], "ac2-a1");

    const a2 = await claim(ctx);
    writeResult(ctx, a2.run_id, [
      { id: "L1:check-switch", action: "FIX", note: "still failing in gate" },
      { id: "L2:AC-2", action: "FIX", note: "scored 1 now" },
    ]);
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a2.run_id, "--verdict", verdict(ctx, "ac2-a2", [{ id: "AC-2", score: 1, citation: "ok" }]))).code).toBe(0);

    let board = replay(readEvents(ctx)).tasks["p1.build"]!;
    expect(board.status).toBe("queued");
    expect(board.attempt).toBe(2);
    expect(board.attempt_base).toBe(2);
    const a2Requeue = readEvents(ctx).filter((e) => e.run_id === a2.run_id && e.event === "requeued").at(-1);
    expect(a2Requeue?.error_code).toBe("BASELINE_RED");
    expect(a2Requeue?.status).toBe("queued");

    writeFileSync(join(ctx.root, marker), "1");
    const a3 = await claim(ctx);
    expect(a3.run_id).toBe("p1.build-a3");
    writeResult(ctx, a3.run_id, [{ id: "BASELINE:main", action: "FIX", note: "waiting for main fix" }]);
    expect((await cli(ctx, "submit", a3.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a3.run_id, "--verdict", verdict(ctx, "ac2-a3", [{ id: "AC-2", score: 1, citation: "ok" }]))).code).toBe(0);

    const a3Requeue = readEvents(ctx).filter((e) => e.run_id === a3.run_id && e.event === "requeued").at(-1);
    expect(a3Requeue?.error_code ?? null).toBeNull();
    expect(a3Requeue?.status).toBe("queued");
    board = replay(readEvents(ctx)).tasks["p1.build"]!;
    expect(board.status).toBe("queued");
  });

  test("AC-3a: with baseline_red on, exit 13 plus L2 score 0 is an ordinary counted failure", async () => {
    const ctx = await started({ baselineRed: "on", humanTier: true, checks: [{ id: "check-13", command: "sh -c 'exit 13'" }], rubricIds: ["AC-3A"] });
    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-3A", score: 0, citation: "missing" }], "ac3a");
    const requeue = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeue?.error_code ?? null).toBeNull();
    expect(requeue?.status).toBe("queued");
  });

  test("AC-3b: with baseline_red on, mixed failing checks (13 + 1) is an ordinary counted failure", async () => {
    const ctx = await started({
      baselineRed: "on",
      humanTier: true,
      checks: [
        { id: "check-13", command: "sh -c 'exit 13'" },
        { id: "check-1", command: "sh -c 'exit 1'" },
      ],
      rubricIds: ["AC-3B"],
    });
    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-3B", score: 1, citation: "ok" }], "ac3b");
    const requeue = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeue?.error_code ?? null).toBeNull();
    expect(requeue?.status).toBe("queued");
  });

  test("AC-3c: with baseline_red on, timeout is an ordinary counted failure", async () => {
    const ctx = await started({ baselineRed: "on", humanTier: true, checks: [{ id: "slow", command: "sh -c 'sleep 2'", timeout_sec: 1 }], rubricIds: ["AC-3C"] });
    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-3C", score: 1, citation: "ok" }], "ac3c");
    const fail = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "verified_fail").at(-1);
    expect(fail?.error_code).toBe("CHECK_TIMEOUT");
    const requeue = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeue?.error_code ?? null).toBeNull();
  });

  test("AC-4: consecutive BASELINE_RED runs block once, pending shows last_error, unblock resets attempt_base", async () => {
    const ctx = await started({ baselineRed: "on", humanTier: true, checks: [{ id: "check-13", command: "sh -c 'exit 13'" }], rubricIds: ["AC-4"] });

    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-4", score: 1, citation: "ok" }], "ac4-a1");

    const a2 = await claim(ctx);
    writeResult(ctx, a2.run_id, [{ id: "BASELINE:main", action: "FIX", note: "waiting" }]);
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a2.run_id, "--verdict", verdict(ctx, "ac4-a2", [{ id: "AC-4", score: 1, citation: "ok" }]))).code).toBe(0);

    const requeue = readEvents(ctx).filter((e) => e.run_id === a2.run_id && e.event === "requeued").at(-1);
    expect(requeue?.error_code).toBe("BASELINE_RED");
    expect(requeue?.status).toBe("blocked_human");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; summary: string }> };
    const blocked = pending.items.find((i) => i.kind === "blocked" && i.id === "p1.build");
    expect(blocked).toBeDefined();
    expect(blocked?.summary).toContain("last_error BASELINE_RED");

    const confirm = await confirmFor(ctx, "blocked", "p1.build");
    expect((await cli(ctx, "unblock", "p1.build", "--confirm", confirm)).code).toBe(0);

    const board = replay(readEvents(ctx)).tasks["p1.build"]!;
    expect(board.status).toBe("queued");
    expect(board.attempt_base).toBe(board.attempt);

    const a3 = await claim(ctx);
    expect(a3.run_id).toBe("p1.build-a3");
  });

  test("AC-5: invalid verify.baseline_red values fail CONFIG_INVALID and name the key", async () => {
    for (const bad of ["yes", true, 1] as const) {
      const ctx = mkCtx();
      const res = await cli(ctx, "init", "--from", draft(ctx, (d) => { d.verify = { baseline_red: bad }; }));
      expect(errCode(res)).toBe("CONFIG_INVALID");
      expect(res.err).toContain("verify.baseline_red");
    }
  });

  test("AC-6: retry capsule after BASELINE_RED shows BASELINE:main first, no L1 ids, and forbids CONTEST", async () => {
    const ctx = await started({ baselineRed: "on", checks: [{ id: "check-13", command: "sh -c 'exit 13'" }], rubricIds: ["AC-6"] });

    const a1 = await claim(ctx);
    await submitAndVerify(ctx, a1.run_id, [{ id: "AC-6", score: 1, citation: "ok" }], "ac6-a1");

    const a2 = await claim(ctx);
    const capsule = readFileSync(join(ctx.root, a2.capsule), "utf8");
    const line = "- BASELINE:main: the previous attempt's failing checks also fail on main; no code change is required for them";
    expect(capsule).toContain(line);
    const prev = capsule.split(`## Previous attempt (${a1.run_id})`)[1] ?? "";
    expect(prev.trim().split("\n")[0]).toBe(line);
    expect(prev).not.toContain("L1:");
    expect(capsule).toContain("CONTEST is not allowed for ids that start with HUMAN:, ERR:, or CONFLICT:");
    expect(capsule).toContain("CONTEST is also not allowed for ids that start with BASELINE:");

    writeResult(ctx, a2.run_id, [{ id: "BASELINE:main", action: "CONTEST", note: "disagree", citation: "x" }]);
    const bad = await cli(ctx, "submit", a2.run_id);
    expect(errCode(bad)).toBe("RESPONSES_INCOMPLETE");
  });

  test("AC-7: errors.ts contains BASELINE_RED remediation and error-codes fixture stays unchanged", () => {
    const errors = readFileSync(join(import.meta.dir, "..", "src", "errors.ts"), "utf8");
    expect(errors).toContain('BASELINE_RED: "Main fails the same checks. Fix main first, then unblock this task."');

    const frozenFixture = readFileSync(join(import.meta.dir, "fixtures", "error-codes-62b4a5f.json"), "utf8");
    expect(frozenFixture).not.toContain("BASELINE_RED");
  });

  test("AC-12: docs and schema document verify.baseline_red default off and exit code 13", () => {
    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("verify.baseline_red");
    expect(ref).toContain("exit code `13`");

    const schema = JSON.parse(readFileSync(join(import.meta.dir, "..", "schema", "efk.schema.json"), "utf8")) as {
      properties?: { verify?: { properties?: { baseline_red?: { enum?: string[]; default?: string } } } };
    };
    expect(schema.properties?.verify?.properties?.baseline_red?.enum).toEqual(["on", "off"]);
    expect(schema.properties?.verify?.properties?.baseline_red?.default).toBe("off");
  });

  test("AC-16: FACTORY.md mentions baseline rerun exit 13 and AGENTS.md equals render output", () => {
    const factoryMd = readFileSync(join(import.meta.dir, "..", "FACTORY.md"), "utf8");
    expect(factoryMd).toContain("exits `13`");
    expect(factoryMd).toContain("BASELINE:main");

    const cfg = Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", ".factory", "config", "factory.yaml"), "utf8")) as {
      approval?: "tty" | "chat";
      plan_review?: { required?: boolean };
    };
    const expectedAgents = renderAgentsMd(factoryMd, cfg.approval ?? "tty", cfg.plan_review?.required === true);
    const agents = readFileSync(join(import.meta.dir, "..", "AGENTS.md"), "utf8");
    expect(agents).toBe(expectedAgents);
    expect(existsSync(join(import.meta.dir, "..", "AGENTS.md"))).toBe(true);
  });
});
