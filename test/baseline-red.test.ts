import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgentsMd } from "../src/render";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import type { Ctx } from "../src/ctx";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";

async function initWithChecks(opts: {
  baseline?: "on" | "off";
  checkCommands: Array<{ id: string; command: string; timeout_sec?: number }>;
  tier?: "AUTO" | "HUMAN";
  approval?: "tty" | "chat";
}): Promise<Ctx> {
  const ctx = mkCtx();
  const d = draft(ctx, (raw) => {
    raw.approval = opts.approval ?? "tty";
    raw.verify = { baseline_red: opts.baseline ?? "off" };
    raw.checks = opts.checkCommands.map((c) => ({ id: c.id, kind: "script", command: c.command, timeout_sec: c.timeout_sec ?? 5 }));
  });
  expect((await cli(ctx, "init", "--from", d)).code).toBe(0);
  const checks = opts.checkCommands.map((c) => c.id).join(", ");
  const plan = writePlan(
    ctx,
    "plan.yaml",
    (s) =>
      s
        .replace("tier: AUTO", `tier: ${opts.tier ?? "HUMAN"}`)
        .replace("checks: [tests-pass]", `checks: [${checks}]`)
        .replace("id: R1", "id: AC-1"),
  );
  expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  return ctx;
}

async function claim(ctx: Ctx): Promise<string> {
  const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  return n.run_id;
}

function writeResult(ctx: Ctx, run: string, responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }>) {
  const body: Record<string, unknown> = { summary: "x", artifacts: [] };
  if (responses) body.responses = responses;
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify(body));
}

function verdict(ctx: Ctx, score: 0 | 1): string {
  const p = join(ctx.root, `v-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ criteria: [{ id: "AC-1", score, citation: "ok" }] }));
  return p;
}

function latestRequeue(ctx: Ctx, run: string) {
  return readEvents(ctx).filter((e) => e.run_id === run && e.event === "requeued").at(-1);
}

describe("self-101 baseline red", () => {
  test("AC-1: baseline_red off keeps exit 13 as ordinary counted failure and second attempt blocks", async () => {
    const ctx = await initWithChecks({ baseline: "off", tier: "HUMAN", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }] });

    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    expect((await cli(ctx, "submit", a1)).code).toBe(0);
    expect((await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 1))).code).toBe(0);
    const r1 = latestRequeue(ctx, a1)!;
    expect(r1.error_code).toBeNull();
    expect(r1.status).toBe("queued");

    const a2 = await claim(ctx);
    writeResult(ctx, a2, [{ id: "L1:c13", action: "FIX", note: "none" }]);
    expect((await cli(ctx, "submit", a2)).code).toBe(0);
    expect((await cli(ctx, "verify", a2, "--verdict", verdict(ctx, 1))).code).toBe(0);
    const r2 = latestRequeue(ctx, a2)!;
    expect(r2.error_code).toBeNull();
    expect(r2.status).toBe("blocked_human");
  });

  test("AC-2: baseline_red on requeues BASELINE_RED and resets attempt budget", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }] });

    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 0));

    const a2 = await claim(ctx);
    writeResult(ctx, a2, [
      { id: "L2:AC-1", action: "FIX", note: "fix" },
      { id: "L1:c13", action: "FIX", note: "fix" },
    ]);
    await cli(ctx, "submit", a2);
    await cli(ctx, "verify", a2, "--verdict", verdict(ctx, 1));
    const rq2 = latestRequeue(ctx, a2)!;
    expect(rq2.error_code).toBe("BASELINE_RED");
    expect(rq2.status).toBe("queued");

    const a3 = await claim(ctx);
    expect(a3.endsWith("-a3")).toBe(true);
    writeResult(ctx, a3, [{ id: "BASELINE:main", action: "FIX", note: "wait for main fix" }]);
    await cli(ctx, "submit", a3);
    await cli(ctx, "verify", a3, "--verdict", verdict(ctx, 0));

    const board = replay(readEvents(ctx));
    expect(board.tasks["p1.build"]?.status).toBe("queued");
  });

  test("AC-3a: check exit 13 + L2 score 0 is ordinary failure (no BASELINE_RED)", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }] });
    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 0));
    expect(latestRequeue(ctx, a1)?.error_code).toBeNull();
  });

  test("AC-3b: mixed failing codes (13 and 1) is ordinary failure (no BASELINE_RED)", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }, { id: "c1", command: "sh -c 'exit 1'" }] });
    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 1));
    expect(latestRequeue(ctx, a1)?.error_code).toBeNull();
  });

  test("AC-3c: timed out check is ordinary failure (no BASELINE_RED)", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", checkCommands: [{ id: "slow", command: "sh -c 'sleep 2'", timeout_sec: 1 }] });
    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 1));
    expect(latestRequeue(ctx, a1)?.error_code).toBeNull();
  });

  test("AC-4: consecutive BASELINE_RED blocks second run, pending shows blocked BASELINE_RED, unblock resets budget", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", approval: "chat", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }] });

    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 1));

    const a2 = await claim(ctx);
    writeResult(ctx, a2, [{ id: "BASELINE:main", action: "FIX", note: "none" }]);
    await cli(ctx, "submit", a2);
    await cli(ctx, "verify", a2, "--verdict", verdict(ctx, 1));

    const rq2 = latestRequeue(ctx, a2)!;
    expect(rq2.error_code).toBe("BASELINE_RED");
    expect(rq2.status).toBe("blocked_human");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; summary: string; confirm: string }> };
    const blocked = pending.items.find((i) => i.kind === "blocked" && i.id === "p1.build");
    expect(blocked?.summary).toContain("BASELINE_RED");

    const prevRunEnv = process.env.EFK_RUN_ID;
    const prevCapsuleEnv = process.env.EFK_CAPSULE_PATH;
    delete process.env.EFK_RUN_ID;
    delete process.env.EFK_CAPSULE_PATH;
    try {
      expect((await cli(ctx, "unblock", "p1.build", "--by-chat", "--quote", "unblock p1.build", "--confirm", blocked!.confirm)).code).toBe(0);
    } finally {
      if (prevRunEnv === undefined) delete process.env.EFK_RUN_ID; else process.env.EFK_RUN_ID = prevRunEnv;
      if (prevCapsuleEnv === undefined) delete process.env.EFK_CAPSULE_PATH; else process.env.EFK_CAPSULE_PATH = prevCapsuleEnv;
    }

    const board = replay(readEvents(ctx));
    expect(board.tasks["p1.build"]?.status).toBe("queued");
    expect(board.tasks["p1.build"]?.attempt_base).toBe(board.tasks["p1.build"]?.attempt);

    const a3 = await claim(ctx);
    expect(a3.endsWith("-a3")).toBe(true);
  });

  test("AC-5: invalid verify.baseline_red values fail CONFIG_INVALID and name the key", async () => {
    for (const bad of ["yes", true, 1] as const) {
      const ctx = mkCtx();
      const d = draft(ctx, (raw) => {
        raw.verify = { baseline_red: bad };
      });
      const r = await cli(ctx, "init", "--from", d);
      expect(r.code).toBe(1);
      expect(errCode(r)).toBe("CONFIG_INVALID");
      expect(r.err).toContain("verify.baseline_red");
    }
  });

  test("AC-6: retry capsule shows BASELINE:main first, drops L1 ids, names BASELINE: in CONTEST guidance, and rejects CONTEST", async () => {
    const ctx = await initWithChecks({ baseline: "on", tier: "HUMAN", checkCommands: [{ id: "c13", command: "sh -c 'exit 13'" }] });
    const a1 = await claim(ctx);
    writeResult(ctx, a1);
    await cli(ctx, "submit", a1);
    await cli(ctx, "verify", a1, "--verdict", verdict(ctx, 1));

    const a2json = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string; capsule: string };
    const capsule = readFileSync(join(ctx.root, a2json.capsule), "utf8");
    const expected = "- BASELINE:main: the previous attempt's failing checks also fail on main; no code change is required for them";
    const prev = capsule.split("## Previous attempt")[1] ?? "";
    const firstBullet = prev.split("\n").map((l) => l.trim()).find((l) => l.startsWith("- "));
    expect(firstBullet).toBe(expected);
    expect(capsule).not.toContain("L1:");
    expect(capsule).toContain("CONTEST is not allowed for ids that start with HUMAN:, ERR:, or CONFLICT:, and also BASELINE:");

    writeResult(ctx, a2json.run_id, [{ id: "BASELINE:main", action: "CONTEST", note: "dispute", citation: "x" }]);
    const submit = await cli(ctx, "submit", a2json.run_id);
    expect(errCode(submit)).toBe("RESPONSES_INCOMPLETE");
  });

  test("AC-7: ERROR_CODES includes BASELINE_RED remediation and error-codes fixture remains unchanged", () => {
    const errors = readFileSync(join(import.meta.dir, "..", "src", "errors.ts"), "utf8");
    expect(errors).toContain('BASELINE_RED: "Main fails the same checks. Fix main first, then unblock this task."');

    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "error-codes-62b4a5f.json"), "utf8")) as Record<string, string>;
    expect(fixture.BASELINE_RED).toBeUndefined();
  });

  test("AC-12: docs/reference and schema document verify.baseline_red and exit code 13", () => {
    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("verify.baseline_red");
    expect(ref).toContain("exit code `13`");

    const schema = JSON.parse(readFileSync(join(import.meta.dir, "..", "schema", "efk.schema.json"), "utf8")) as { properties?: Record<string, any> };
    const baseline = schema.properties?.verify?.properties?.baseline_red;
    expect(baseline?.enum).toEqual(["on", "off"]);
    expect(baseline?.default).toBe("off");
  });

  test("AC-16: FACTORY Gates mention main rerun + exit 13, and AGENTS.md matches render output", () => {
    const factory = readFileSync(join(import.meta.dir, "..", "FACTORY.md"), "utf8");
    expect(factory).toContain("rerun those names on the fetched `origin/main` commit");
    expect(factory).toContain("exit 13");

    const rendered = renderAgentsMd(factory, "chat", true);
    const agents = readFileSync(join(import.meta.dir, "..", "AGENTS.md"), "utf8");
    expect(agents).toBe(rendered);
  });
});
