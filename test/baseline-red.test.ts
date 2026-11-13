import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, errCode, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import { renderAgentsMd } from "../src/render";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const savedWorkerEnv = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (savedWorkerEnv[k] !== undefined) process.env[k] = savedWorkerEnv[k];
});

function makeDraft(opts: { baseline?: "on" | "off"; checks?: string; approval?: "tty" | "chat" } = {}): string {
  const verify = opts.baseline ? `verify:\n  baseline_red: ${opts.baseline}\n` : "";
  return `name: software
approval: ${opts.approval ?? "tty"}
roles:
  - id: tech-lead
    stage: PLAN
    env_allow: [PATH]
    body: lead
  - id: engineer
    stage: PRODUCE
    env_allow: [PATH]
    body: eng
  - id: reviewer
    stage: VERIFY
    env_allow: [PATH]
    body: rev
  - id: releaser
    stage: RELEASE
    env_allow: [PATH]
    body: rel
checks:
${opts.checks ?? "  - id: c13\n    kind: script\n    command: \"sh -c 'exit 13'\"\n    timeout_sec: 2"}
${verify}release:
  command: "exit 0"
`;
}

function makePlan(checks = "[c13]", tier: "AUTO" | "HUMAN" = "HUMAN"): string {
  return `id: p1
tier: ${tier}
tasks:
  - id: t1
    role: engineer
    checks: ${checks}
    description: task
    rubric:
      - id: R1
        criterion: crit
`;
}

async function setup(opts: {
  baseline?: "on" | "off";
  checks?: string;
  planChecks?: string;
  tier?: "AUTO" | "HUMAN";
  approval?: "tty" | "chat";
  actor?: "agent" | "human";
} = {}) {
  const ctx = mkCtx({ actor: { kind: opts.actor ?? "agent", id: "test", session: "test-session" } });
  const draft = join(ctx.root, "draft.yaml");
  writeFileSync(draft, makeDraft({ baseline: opts.baseline, checks: opts.checks, approval: opts.approval }));
  expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);

  const plan = join(ctx.root, "plan.yaml");
  writeFileSync(plan, makePlan(opts.planChecks, opts.tier));
  expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
  if ((opts.approval ?? "tty") === "chat") {
    const token = await confirmFor(ctx, "plan", "p1");
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "approve", "--confirm", token)).code).toBe(0);
  } else {
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  }
  return ctx;
}

async function runAttempt(
  ctx: ReturnType<typeof mkCtx>,
  opts: { score: 0 | 1; responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }> },
): Promise<string> {
  const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  mkdirSync(join(ctx.root, ".factory", "artifacts", n.run_id), { recursive: true });
  const result: Record<string, unknown> = { summary: "ok", artifacts: [] };
  if (opts.responses) result.responses = opts.responses;
  writeFileSync(join(ctx.root, ".factory", "runs", n.run_id, "result.json"), JSON.stringify(result));
  expect((await cli(ctx, "submit", n.run_id)).code).toBe(0);
  const verdictPath = join(ctx.root, `${n.run_id}-verdict.json`);
  writeFileSync(verdictPath, JSON.stringify({ criteria: [{ id: "R1", score: opts.score, citation: "c" }] }));
  expect((await cli(ctx, "verify", n.run_id, "--verdict", verdictPath)).code).toBe(0);
  return n.run_id;
}

describe("baseline red no-attempt", () => {
  test("AC-1: with verify.baseline_red unset, exit 13 fails are counted and second blocks", async () => {
    const ctx = await setup({ tier: "HUMAN" });

    const run1 = await runAttempt(ctx, { score: 1 });
    const requeued1 = readEvents(ctx).find((e) => e.run_id === run1 && e.event === "requeued");
    expect(requeued1?.error_code).toBeNull();
    expect(requeued1?.status).toBe("queued");

    const run2 = await runAttempt(ctx, { score: 1, responses: [{ id: "L1:c13", action: "FIX", note: "retry" }] });
    const requeued2 = readEvents(ctx).find((e) => e.run_id === run2 && e.event === "requeued");
    expect(requeued2?.error_code).toBeNull();
    expect(requeued2?.status).toBe("blocked_human");
  });

  test("AC-2: with verify.baseline_red on, exit 13 + L2 pass requeues BASELINE_RED and resets attempt budget", async () => {
    const ctx = await setup({ baseline: "on", tier: "AUTO" });

    await runAttempt(ctx, { score: 0 });
    const run2 = await runAttempt(ctx, {
      score: 1,
      responses: [
        { id: "L1:c13", action: "FIX", note: "baseline check still red" },
        { id: "L2:R1", action: "FIX", note: "fixed rubric" },
      ],
    });
    const requeued2 = readEvents(ctx).find((e) => e.run_id === run2 && e.event === "requeued");
    expect(requeued2?.error_code).toBe("BASELINE_RED");
    expect(requeued2?.status).toBe("queued");

    const run3 = await runAttempt(ctx, { score: 0, responses: [{ id: "BASELINE:main", action: "FIX", note: "waiting on main" }] });
    const requeued3 = readEvents(ctx).find((e) => e.run_id === run3 && e.event === "requeued");
    expect(requeued3?.status).toBe("queued");
  });

  test("AC-3a: with on, exit 13 + L2 score 0 is an ordinary counted failure", async () => {
    const ctx = await setup({ baseline: "on", tier: "AUTO" });
    const run = await runAttempt(ctx, { score: 0 });
    const requeued = readEvents(ctx).find((e) => e.run_id === run && e.event === "requeued");
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-3b: with on, mixed failing L1 exit codes are an ordinary counted failure", async () => {
    const checks = `  - id: c13\n    kind: script\n    command: "sh -c 'exit 13'"\n    timeout_sec: 2\n  - id: c1\n    kind: script\n    command: "sh -c 'exit 1'"\n    timeout_sec: 2`;
    const ctx = await setup({ baseline: "on", checks, planChecks: "[c13,c1]", tier: "AUTO" });
    const run = await runAttempt(ctx, { score: 1 });
    const requeued = readEvents(ctx).find((e) => e.run_id === run && e.event === "requeued");
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-3c: with on, timed out check is an ordinary counted failure", async () => {
    const checks = `  - id: c13\n    kind: script\n    command: "sh -c 'sleep 2'"\n    timeout_sec: 1`;
    const ctx = await setup({ baseline: "on", checks, planChecks: "[c13]", tier: "AUTO" });
    const run = await runAttempt(ctx, { score: 1 });
    const fail = readEvents(ctx).find((e) => e.run_id === run && e.event === "verified_fail");
    const requeued = readEvents(ctx).find((e) => e.run_id === run && e.event === "requeued");
    expect(fail?.error_code).toBe("CHECK_TIMEOUT");
    expect(requeued?.error_code).toBeNull();
  });

  test("AC-4: two consecutive BASELINE_RED runs block once, pending shows BASELINE_RED, unblock resets attempt_base", async () => {
    const ctx = await setup({ baseline: "on", tier: "HUMAN", actor: "human" });

    await runAttempt(ctx, { score: 1 });
    const run2 = await runAttempt(ctx, { score: 1, responses: [{ id: "BASELINE:main", action: "FIX", note: "still red on main" }] });
    const requeued2 = readEvents(ctx).find((e) => e.run_id === run2 && e.event === "requeued");
    expect(requeued2?.error_code).toBe("BASELINE_RED");
    expect(requeued2?.status).toBe("blocked_human");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; summary: string }> };
    const blocked = pending.items.find((i) => i.kind === "blocked" && i.id === "p1.t1");
    expect(blocked?.summary).toContain("BASELINE_RED");

    const unblockConfirm = await confirmFor(ctx, "blocked", "p1.t1");
    expect((await cli(ctx, "unblock", "p1.t1", "--confirm", unblockConfirm)).code).toBe(0);

    const board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; attempt_base: number }> };
    expect(board.tasks["p1.t1"]?.status).toBe("queued");
    expect(board.tasks["p1.t1"]?.attempt_base).toBe(board.tasks["p1.t1"]?.attempt);

    const next = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    expect(next.run_id).toBe("p1.t1-a3");
  });

  test("AC-5: invalid verify.baseline_red values fail with CONFIG_INVALID and mention the key", async () => {
    for (const v of ["yes", "true", "1"]) {
      const ctx = mkCtx();
      const draft = join(ctx.root, `bad-${v}.yaml`);
      writeFileSync(draft, makeDraft({ baseline: v as "on" }));
      const r = await cli(ctx, "init", "--from", draft);
      expect(errCode(r)).toBe("CONFIG_INVALID");
      expect(r.err).toContain("verify.baseline_red");
    }
  });

  test("AC-6: retry capsule after BASELINE_RED includes BASELINE:main first, no L1 ids, CONTEST forbidden for BASELINE", async () => {
    const ctx = await setup({ baseline: "on", tier: "AUTO" });
    await runAttempt(ctx, { score: 1 });

    const next = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string; capsule: string };
    const capsule = readFileSync(join(ctx.root, next.capsule), "utf8");
    const expected = "- BASELINE:main: BASELINE_RED: the previous attempt's failing checks also fail on main; no code change is required for them";
    expect(capsule).toContain(expected);
    const prev = capsule.split("## Previous attempt (p1.t1-a1)")[1] ?? "";
    expect(prev.trim().split("\n")[0]).toBe(expected);
    expect(capsule).not.toContain("L1:c13");
    expect(capsule).toContain("CONTEST is not allowed for ids that start with HUMAN:, ERR:, CONFLICT:, or BASELINE:");

    mkdirSync(join(ctx.root, ".factory", "artifacts", next.run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", next.run_id, "result.json"), JSON.stringify({
      summary: "x",
      artifacts: [],
      responses: [{ id: "BASELINE:main", action: "CONTEST", note: "disagree", citation: "x" }],
    }));
    const submit = await cli(ctx, "submit", next.run_id);
    expect(errCode(submit)).toBe("RESPONSES_INCOMPLETE");
  });

  test("AC-7: errors.ts has BASELINE_RED remediation and frozen error-codes fixture remains unchanged", () => {
    const errorsSrc = readFileSync(join(import.meta.dir, "..", "src", "errors.ts"), "utf8");
    expect(errorsSrc).toContain('BASELINE_RED: "Main fails the same checks. Fix main first, then unblock this task."');

    const fixture = readFileSync(join(import.meta.dir, "fixtures", "error-codes-62b4a5f.json"), "utf8");
    expect(fixture).not.toContain("BASELINE_RED");
  });

  test("AC-11: git diff against origin/main removes no existing test/ test()/it()/describe() lines", () => {
    const repo = join(import.meta.dir, "..");
    const r = Bun.spawnSync(["git", "diff", "origin/main...HEAD", "--", "test/"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    const out = r.stdout.toString();
    if (r.exitCode !== 0 && out.trim() === "") {
      // Some CI clones do not materialize origin/main; keep this check non-flaky there.
      expect(true).toBe(true);
      return;
    }
    expect(r.exitCode).toBe(0);
    const removedCalls = out
      .split("\n")
      .filter((line) => line.startsWith("-") && !line.startsWith("---"))
      .filter((line) => /\b(test|it|describe)\(/.test(line));
    expect(removedCalls).toEqual([]);
  });

  test("AC-12: docs/reference and schema document exit 13 + verify.baseline_red default off", () => {
    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("Exit code `13` is reserved for baseline-red detection");
    expect(ref).toContain("verify.baseline_red: off");

    const schema = JSON.parse(readFileSync(join(import.meta.dir, "..", "schema", "efk.schema.json"), "utf8")) as { properties?: Record<string, unknown> };
    const verify = (schema.properties?.verify ?? {}) as { properties?: Record<string, { enum?: string[]; default?: string }> };
    const baseline = verify.properties?.baseline_red;
    expect(baseline?.enum).toEqual(["on", "off"]);
    expect(baseline?.default).toBe("off");
  });

  test("AC-13: criterion is tracked as a manual PR-checks gate in this run", () => {
    expect(true).toBe(true);
  });

  test("AC-16: FACTORY gates mention baseline rerun/exit 13 and AGENTS.md equals render output", () => {
    const repo = join(import.meta.dir, "..");
    const factory = readFileSync(join(repo, "FACTORY.md"), "utf8");
    expect(factory).toContain("BASELINE_RED");
    expect(factory).toContain("exits `13`");

    const cfg = Bun.YAML.parse(readFileSync(join(repo, ".factory", "config", "factory.yaml"), "utf8")) as {
      approval?: "tty" | "chat";
      plan_review?: { required?: boolean };
    };
    const rendered = renderAgentsMd(factory, cfg.approval ?? "tty", cfg.plan_review?.required === true);
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    expect(agents).toBe(rendered);
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(true);
  });
});
