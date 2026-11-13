import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, errCode, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import { renderAgentsMd } from "../src/render";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

function makeDraft(ctx: ReturnType<typeof mkCtx>, opts: { baselineRed?: "on" | "off"; checks?: string[] } = {}): string {
  const checks = opts.checks ?? ["bun .factory/checks/flexible-check.ts"];
  const verify = opts.baselineRed ? `verify:\n  baseline_red: ${opts.baselineRed}\n` : "";
  const checksYaml = checks.map((command, i) => `  - id: gate${i + 1}\n    kind: script\n    command: ${JSON.stringify(command)}\n    timeout_sec: 2\n    file: checks/flexible-check.ts\n`).join("");
  const draftDir = join(ctx.root, "draft");
  mkdirSync(join(draftDir, "checks"), { recursive: true });
  writeFileSync(
    join(draftDir, "checks", "flexible-check.ts"),
    `import { readFileSync } from "node:fs";\nlet mode = "0";\ntry { mode = readFileSync(".factory/check-mode", "utf8").trim(); } catch {}\nif (mode === "timeout") await Bun.sleep(3000);\nconst code = Number(mode || "0");\nprocess.exit(Number.isFinite(code) ? code : 1);\n`,
  );
  const body = `name: baseline-red\napproval: tty\nroles:\n  - { id: tech-lead, stage: PLAN }\n  - { id: engineer, stage: PRODUCE }\n  - { id: reviewer, stage: VERIFY }\n  - { id: releaser, stage: RELEASE }\nchecks:\n${checksYaml}tiers:\n  rules:\n    - { match: { role: engineer }, min_tier: HUMAN }\nrelease: { command: \"true\" }\n${verify}`;
  const p = join(draftDir, "draft.yaml");
  writeFileSync(p, body);
  return p;
}

function writePlan(ctx: ReturnType<typeof mkCtx>, checks: string[] = ["gate1"]): string {
  const p = join(ctx.root, "plan.yaml");
  writeFileSync(
    p,
    `id: p1\ntier: HUMAN\ntasks:\n  - id: build\n    role: engineer\n    checks: [${checks.join(", ")}]\n    description: task\n    rubric:\n      - id: R1\n        criterion: must pass\n`,
  );
  return p;
}

async function claimAndSubmit(
  ctx: ReturnType<typeof mkCtx>,
  responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }>,
): Promise<{ run_id: string; capsule: string }> {
  const next = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string; capsule: string };
  const run = next.run_id;
  writeFileSync(
    join(ctx.root, ".factory", "runs", run, "result.json"),
    JSON.stringify({ summary: run, artifacts: [], ...(responses ? { responses } : {}) }),
  );
  expect((await cli(ctx, "submit", run)).code).toBe(0);
  return next;
}

async function verifyRun(ctx: ReturnType<typeof mkCtx>, run: string, mode: string, score: 0 | 1): Promise<void> {
  writeFileSync(join(ctx.root, ".factory", "check-mode"), mode);
  const verdict = join(ctx.root, `${run}-verdict.json`);
  writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score, citation: "c" }] }));
  expect((await cli(ctx, "verify", run, "--verdict", verdict)).code).toBe(0);
}

describe("self-101 baseline red no-attempt", () => {
  test("AC-1: baseline_red off treats exit 13 as ordinary counted failure and blocks on second attempt", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "off" }))).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "13", 1);

    const a2 = await claimAndSubmit(ctx, [{ id: "L1:gate1", action: "FIX", note: "retry" }]);
    await verifyRun(ctx, a2.run_id, "13", 1);

    const events = readEvents(ctx).filter((e) => e.task_id === "p1.build");
    const requeues = events.filter((e) => e.event === "requeued");
    expect(requeues.at(0)?.error_code).toBeNull();
    expect(requeues.at(1)?.status).toBe("blocked_human");
  });

  test("AC-2: baseline_red on requeues BASELINE_RED on attempt 2 and resets budget base", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on" }))).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "1", 1);

    const a2 = await claimAndSubmit(ctx, [{ id: "L1:gate1", action: "FIX", note: "retry" }]);
    await verifyRun(ctx, a2.run_id, "13", 1);

    const requeued = readEvents(ctx).filter((e) => e.run_id === a2.run_id && e.event === "requeued").at(-1);
    expect(requeued?.error_code).toBe("BASELINE_RED");
    expect(requeued?.status).toBe("queued");

    const a3 = await claimAndSubmit(ctx, [{ id: "BASELINE:main", action: "FIX", note: "main still red" }]);
    expect(a3.run_id).toBe("p1.build-a3");
    await verifyRun(ctx, a3.run_id, "1", 1);

    const board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; attempt_base: number }> };
    expect(board.tasks["p1.build"]?.status).toBe("queued");
    expect(board.tasks["p1.build"]?.attempt).toBe(3);
    expect(board.tasks["p1.build"]?.attempt_base).toBe(2);
  });

  test("AC-3a: with baseline_red on, exit 13 plus L2 score 0 is counted failure (no BASELINE_RED)", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on" }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "13", 0);
    const requeued = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-3b: with baseline_red on, mixed failing exits (13 and 1) are counted failure (no BASELINE_RED)", async () => {
    const ctx = mkCtx();
    const checks = ["exit 13", "exit 1"];
    await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on", checks }));
    await cli(ctx, "plan", "add", writePlan(ctx, ["gate1", "gate2"]));
    await cli(ctx, "approve", "p1");
    const a1 = await claimAndSubmit(ctx);
    const verdict = join(ctx.root, `${a1.run_id}-verdict.json`);
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);
    const requeued = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-3c: with baseline_red on, timeout is CHECK_TIMEOUT and not BASELINE_RED", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on" }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "timeout", 1);
    const fail = readEvents(ctx).find((e) => e.run_id === a1.run_id && e.event === "verified_fail");
    expect(fail?.error_code).toBe("CHECK_TIMEOUT");
    const requeued = readEvents(ctx).filter((e) => e.run_id === a1.run_id && e.event === "requeued").at(-1);
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-4: second consecutive BASELINE_RED blocks, appears in pending, and unblock resets attempt_base", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on" }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");

    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "13", 1);

    const a2 = await claimAndSubmit(ctx, [{ id: "BASELINE:main", action: "FIX", note: "still baseline" }]);
    await verifyRun(ctx, a2.run_id, "13", 1);

    const requeued = readEvents(ctx).filter((e) => e.run_id === a2.run_id && e.event === "requeued").at(-1);
    expect(requeued?.error_code).toBe("BASELINE_RED");
    expect(requeued?.status).toBe("blocked_human");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; summary: string }> };
    const blocked = pending.items.find((i) => i.kind === "blocked" && i.id === "p1.build");
    expect(blocked?.summary).toContain("BASELINE_RED");

    const confirm = await confirmFor(ctx, "blocked", "p1.build");
    expect((await cli(ctx, "unblock", "p1.build", "--confirm", confirm)).code).toBe(0);
    const board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; attempt_base: number }> };
    expect(board.tasks["p1.build"]?.status).toBe("queued");
    expect(board.tasks["p1.build"]?.attempt_base).toBe(board.tasks["p1.build"]?.attempt);

    const a3 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    expect(a3.run_id).toBe("p1.build-a3");
  });

  test("AC-5: verify.baseline_red accepts only on/off", async () => {
    for (const bad of ["yes", "true", "1"]) {
      const ctx = mkCtx();
      const draft = join(ctx.root, "draft.yaml");
      writeFileSync(
        draft,
        `name: bad\nroles:\n  - { id: tech-lead, stage: PLAN }\n  - { id: engineer, stage: PRODUCE }\n  - { id: reviewer, stage: VERIFY }\n  - { id: releaser, stage: RELEASE }\nchecks:\n  - { id: c1, kind: script, command: \"true\" }\nrelease: { command: \"true\" }\nverify:\n  baseline_red: ${bad}\n`,
      );
      const r = await cli(ctx, "init", "--from", draft);
      expect(r.code).toBe(1);
      expect(errCode(r)).toBe("CONFIG_INVALID");
      expect(r.err).toContain("verify.baseline_red");
    }
  });

  test("AC-6: retry capsule after BASELINE_RED starts with BASELINE:main, drops L1 ids, and forbids CONTEST", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", makeDraft(ctx, { baselineRed: "on" }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");

    const a1 = await claimAndSubmit(ctx);
    await verifyRun(ctx, a1.run_id, "13", 1);

    const a2 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string; capsule: string };
    const capsule = readFileSync(join(ctx.root, a2.capsule), "utf8");
    const expected = "- BASELINE:main: the previous attempt's failing checks also fail on main; no code change is required for them";
    const prev = capsule.split(`## Previous attempt (${a1.run_id})`)[1] ?? "";
    expect(prev.trim().split("\n")[0]).toBe(expected);
    expect(capsule).toContain(expected);
    expect(capsule).not.toContain("- L1:");
    expect(capsule).toContain("CONFLICT:, or BASELINE:.");

    writeFileSync(
      join(ctx.root, ".factory", "runs", a2.run_id, "result.json"),
      JSON.stringify({
        summary: "contest baseline",
        artifacts: [],
        responses: [{ id: "BASELINE:main", action: "CONTEST", note: "disagree", citation: "x" }],
      }),
    );
    const submit = await cli(ctx, "submit", a2.run_id);
    expect(submit.code).toBe(1);
    expect(errCode(submit)).toBe("RESPONSES_INCOMPLETE");
  });

  test("AC-7: ERROR_CODES includes BASELINE_RED remediation and error-codes fixture stays unchanged", () => {
    const errorsSrc = readFileSync(join(import.meta.dir, "../src/errors.ts"), "utf8");
    expect(errorsSrc).toContain("BASELINE_RED: \"Main fails the same checks. Fix main first, then unblock this task.\"");

    const fixture = readFileSync(join(import.meta.dir, "fixtures/error-codes-62b4a5f.json"), "utf8");
    expect(fixture).not.toContain("BASELINE_RED");
  });

  test("AC-11: git diff against origin/main removes no existing test/it/describe lines in test/", () => {
    const r = Bun.spawnSync(["git", "diff", "origin/main...HEAD", "--", "test/"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
    const diff = r.stdout.toString();
    const removed = diff
      .split("\n")
      .filter((line) => line.startsWith("-") && !line.startsWith("---") && /(test\(|it\(|describe\()/.test(line));
    expect(removed).toEqual([]);
  });

  test("AC-12: docs/reference and schema describe verify.baseline_red with default off and reserved exit 13", () => {
    const ref = readFileSync(join(import.meta.dir, "../docs/reference.md"), "utf8");
    expect(ref).toContain("verify.baseline_red");
    expect(ref).toContain("Exit code `13` is reserved");
    expect(ref).toContain("off` default");

    const schema = JSON.parse(readFileSync(join(import.meta.dir, "../schema/efk.schema.json"), "utf8")) as {
      properties?: { verify?: { properties?: { baseline_red?: { enum?: string[]; default?: string } } } };
    };
    expect(schema.properties?.verify?.properties?.baseline_red?.enum).toEqual(["on", "off"]);
    expect(schema.properties?.verify?.properties?.baseline_red?.default).toBe("off");
  });

  test("AC-16: FACTORY gates mention baseline main rerun + exit 13 and AGENTS.md matches efk render output", () => {
    const root = join(import.meta.dir, "..");
    const factoryMd = readFileSync(join(root, "FACTORY.md"), "utf8");
    expect(factoryMd).toContain("re-runs those names on `origin/main`");
    expect(factoryMd).toContain("exits 13");

    const cfg = Bun.YAML.parse(readFileSync(join(root, ".factory/config/factory.yaml"), "utf8")) as { approval?: "tty" | "chat"; plan_review?: { required?: boolean } };
    const expectedAgents = renderAgentsMd(factoryMd, cfg.approval ?? "tty", cfg.plan_review?.required === true);
    const actualAgents = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(actualAgents).toBe(expectedAgents);
  });
});
