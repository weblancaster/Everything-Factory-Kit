import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, fakePrompter, mkCtx, writePlan, echoPhrase, env } from "./helpers";
import { EfkError, ERROR_CODES } from "../src/errors";
import { scrubString } from "../src/scrub";
import pkg from "../package.json";
import { buildEvent, readEvents, readEventsAt, validateEvent } from "../src/events";
import { replay } from "../src/replay";
import { reviewFailed } from "../src/commands/work";
import { sha256 } from "../src/hash";
import { interpolate } from "../src/spawn";
import type { Ctx } from "../src/ctx";

const role = (id: string, stage: string) => ({ id, stage });
const fail = async (mod: (d: Record<string, unknown>) => void, code: string) => {
  const ctx = mkCtx();
  const r = await cli(ctx, "init", "--from", draft(ctx, mod));
  expect(r.code).toBe(1);
  expect(errCode(r)).toBe(code);
  expect(existsSync(join(ctx.root, ".factory"))).toBe(false); // AC-4: nothing written
};

async function withUnsetWorkerEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevRun = process.env.EFK_RUN_ID;
  const prevCapsule = process.env.EFK_CAPSULE_PATH;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
  try {
    return await fn();
  } finally {
    if (prevRun === undefined) delete process.env.EFK_RUN_ID;
    else process.env.EFK_RUN_ID = prevRun;
    if (prevCapsule === undefined) delete process.env.EFK_CAPSULE_PATH;
    else process.env.EFK_CAPSULE_PATH = prevCapsule;
  }
}

describe("topology (AC-3, AC-4, AC-15)", () => {
  test("4 PRODUCE default limit -> PRODUCERS_GT_3", () => fail((d) => ((d.roles as unknown[]).push(role("a", "PRODUCE"), role("b", "PRODUCE"), role("c", "PRODUCE")), undefined), "PRODUCERS_GT_3"));
  test("3 PRODUCE with no limits config passes init and uses default limit 3", async () => {
    const ctx = mkCtx();
    const p = draft(ctx, (d) => {
      delete d.limits;
      (d.roles as unknown[]).push(role("a", "PRODUCE"), role("b", "PRODUCE")); // 1 default + 2 added = 3 PRODUCE roles
    });
    const r = await cli(ctx, "init", "--from", p);
    expect(r.code).toBe(0);
    expect(existsSync(join(ctx.root, ".factory/efk.yaml"))).toBe(true);
  });
  test("5 PRODUCE with limits.max_producers: 5 passes init and records limits in efk.yaml", async () => {
    const ctx = mkCtx();
    const p = draft(ctx, (d) => {
      d.limits = { max_producers: 5 };
      (d.roles as unknown[]).push(
        role("a", "PRODUCE"),
        role("b", "PRODUCE"),
        role("c", "PRODUCE"),
        role("d", "PRODUCE"),
      ); // 1 default + 4 added = 5 PRODUCE roles
    });
    const r = await cli(ctx, "init", "--from", p);
    expect(r.code).toBe(0);
    const saved = JSON.parse(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")) as Record<string, unknown>;
    expect(saved.limits).toEqual({ max_producers: 5 });
  });
  test("6 PRODUCE with limits.max_producers: 5 -> PRODUCERS_GT_3", () =>
    fail((d) => {
      d.limits = { max_producers: 5 };
      (d.roles as unknown[]).push(
        role("a", "PRODUCE"),
        role("b", "PRODUCE"),
        role("c", "PRODUCE"),
        role("d", "PRODUCE"),
        role("e", "PRODUCE"),
      ); // 1 default + 5 added = 6 PRODUCE roles
    }, "PRODUCERS_GT_3"));
  test("PRODUCE count exceeding custom max_producers -> PRODUCERS_GT_3", () =>
    fail((d) => {
      d.limits = { max_producers: 2 };
      (d.roles as unknown[]).push(role("a", "PRODUCE"), role("b", "PRODUCE")); // 3 PRODUCE roles total
    }, "PRODUCERS_GT_3"));
  test("limits.max_producers invalid values -> CONFIG_INVALID", async () => {
    await fail((d) => { d.limits = { max_producers: 0 }; }, "CONFIG_INVALID");
    await fail((d) => { d.limits = { max_producers: 13 }; }, "CONFIG_INVALID");
    await fail((d) => { d.limits = { max_producers: 3.5 }; }, "CONFIG_INVALID");
    await fail((d) => { d.limits = { max_producers: "3" as unknown as number }; }, "CONFIG_INVALID");
    await fail((d) => { d.limits = "not-an-object" as unknown as Record<string, unknown>; }, "CONFIG_INVALID");
  });
  test("PRODUCERS_GT_3 message and remediation format", async () => {
    expect(ERROR_CODES.PRODUCERS_GT_3).toBe("Merge roles, or raise limits.max_producers (max 12).");
    const err = new EfkError("PRODUCERS_GT_3", "at most 4 PRODUCE roles (limits.max_producers), found 5");
    expect(err.code).toBe("PRODUCERS_GT_3");
    expect(err.message).toBe("at most 4 PRODUCE roles (limits.max_producers), found 5");
    expect(err.remediation).toBe("Merge roles, or raise limits.max_producers (max 12).");

    const ctx = mkCtx();
    const p = draft(ctx, (d) => {
      d.limits = { max_producers: 4 };
      (d.roles as unknown[]).push(role("a", "PRODUCE"), role("b", "PRODUCE"), role("c", "PRODUCE"), role("d", "PRODUCE")); // 5 PRODUCE roles
    });
    const r = await cli(ctx, "init", "--from", p);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.err) as { error_code: string; message: string; remediation: string };
    expect(parsed.error_code).toBe("PRODUCERS_GT_3");
    expect(parsed.message).toContain("at most 4 PRODUCE roles (limits.max_producers), found 5");
  });
  test("0 VERIFY", () => fail((d) => (d.roles = (d.roles as { stage: string }[]).filter((r) => r.stage !== "VERIFY")), "NO_VERIFIER"));
  test("2 PLAN", () => fail((d) => (d.roles as unknown[]).push(role("pm2", "PLAN")), "PLAN_ROLE_COUNT"));
  test("0 script checks", () => fail((d) => (d.checks = []), "NO_DETERMINISTIC_CHECK"));
  test("FACTORY.md 101 lines", () => fail((d) => (d.index = `${"x\n".repeat(101)}`), "INDEX_TOO_LONG"));
  test("role body 121 lines", () => fail((d) => ((d.roles as Record<string, unknown>[])[1]!.body = "x\n".repeat(121)), "ROLE_TOO_LONG"));
  test("100/120 lines are fine", async () => {
    const ctx = mkCtx();
    const p = draft(ctx, (d) => ((d.index = "x\n".repeat(100)), ((d.roles as Record<string, unknown>[])[1]!.body = "x\n".repeat(120))));
    expect((await cli(ctx, "init", "--from", p)).code).toBe(0);
  });
});

describe("approval (TTY + chat)", () => {
  const setup = async (prompter: Ctx["prompter"], mod: (d: Record<string, unknown>) => void = () => {}) => {
    const ctx = mkCtx({ prompter });
    await cli(ctx, "init", "--from", draft(ctx, mod));
    await cli(ctx, "plan", "add", writePlan(ctx));
    return ctx;
  };
  test("non-TTY refused, approvals.json absent", async () => {
    const ctx = await setup(fakePrompter(() => "", false));
    const r = await cli(ctx, "approve", "p1");
    expect(errCode(r)).toBe("APPROVAL_REQUIRES_TTY");
    expect(existsSync(join(ctx.root, ".factory/approvals.json"))).toBe(false);
  });
  test("wrong phrase refused, approvals.json absent", async () => {
    const ctx = await setup(fakePrompter(() => "nope"));
    expect(errCode(await cli(ctx, "approve", "p1"))).toBe("APPROVAL_CHALLENGE_FAILED");
    expect(existsSync(join(ctx.root, ".factory/approvals.json"))).toBe(false);
  });
  test("right phrase approves, records shas", async () => {
    const ctx = await setup(fakePrompter(echoPhrase));
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
    const a = (JSON.parse(readFileSync(join(ctx.root, ".factory/approvals.json"), "utf8")) as Record<string, string>[])[0]!;
    expect(a.plan_sha256).toHaveLength(64);
    expect(a.challenge_sha256).toHaveLength(64);
    expect(a.approved_via).toBe("tty");
  });
  test("challenge is 6 words", async () => {
    let seen = "";
    const ctx = await setup(fakePrompter((p) => ((seen = echoPhrase(p)), seen)));
    await cli(ctx, "approve", "p1");
    expect(seen.split(" ")).toHaveLength(6);
  });

  test("chat approve records quote and event hashes", async () => {
    await withUnsetWorkerEnv(async () => {
      const ctx = await setup(fakePrompter(() => "", false), (d) => { d.approval = "chat"; });
      expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes go", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
      const approvals = JSON.parse(readFileSync(join(ctx.root, ".factory/approvals.json"), "utf8")) as Array<Record<string, string | null>>;
      expect(approvals[0]?.quote).toBe("yes go");
      expect(approvals[0]?.approved_via).toBe("chat");
      const approved = readEvents(ctx).find((e) => e.event === "plan_approved" && e.plan_id === "p1");
      expect(approved?.approved_via).toBe("chat");
      expect(approved?.quote_sha256).toBe(sha256("yes go"));
    });
  });

  test("chat refusal codes write nothing", async () => {
    await withUnsetWorkerEnv(async () => {
      const ttyCtx = await setup(fakePrompter(echoPhrase));
      const beforeDisabled = readFileSync(join(ttyCtx.root, ".factory/events.jsonl"), "utf8").length;
      expect(errCode(await cli(ttyCtx, "approve", "p1", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CHAT_DISABLED");
      const afterDisabled = readFileSync(join(ttyCtx.root, ".factory/events.jsonl"), "utf8").length;
      expect(afterDisabled).toBe(beforeDisabled);

      const chatCtx = await setup(fakePrompter(() => "", false), (d) => { d.approval = "chat"; });
      const beforeQuote = readFileSync(join(chatCtx.root, ".factory/events.jsonl"), "utf8").length;
      expect(errCode(await cli(chatCtx, "approve", "p1", "--by-chat"))).toBe("APPROVAL_QUOTE_REQUIRED");
      expect(errCode(await cli(chatCtx, "approve", "p1", "--by-chat", "--quote", "   "))).toBe("APPROVAL_QUOTE_REQUIRED");
      const afterQuote = readFileSync(join(chatCtx.root, ".factory/events.jsonl"), "utf8").length;
      expect(afterQuote).toBe(beforeQuote);

      process.env.EFK_RUN_ID = "run-from-worker";
      try {
        expect(errCode(await cli(chatCtx, "approve", "p1", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_FROM_WORKER");
      } finally {
        delete process.env.EFK_RUN_ID;
      }
      const afterWorker = readFileSync(join(chatCtx.root, ".factory/events.jsonl"), "utf8").length;
      expect(afterWorker).toBe(beforeQuote);
    });
  });
});

/** An approved factory with one queued task and `claimed` run. */
async function started(over: Partial<Ctx> = {}, tweak?: (s: string) => string) {
  const ctx = mkCtx(over);
  await cli(ctx, "init", "--from", draft(ctx));
  await cli(ctx, "plan", "add", writePlan(ctx, "plan.yaml", tweak));
  await cli(ctx, "approve", "p1");
  return ctx;
}
const pull = async (ctx: Ctx, r = "engineer") => JSON.parse((await cli(ctx, "next", "--role", r, "--json")).out) as { run_id: string; task: string | null; capsule: string };
const PASS = { passed: 3, failed: 0 };
const FAIL = { passed: 3, failed: 1 };
const produce = (ctx: Ctx, run: string, report: { passed: number; failed: number }, diff = "+++ b/src/a.ts\n") => {
  const dir = join(ctx.root, ".factory/artifacts", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify(report));
  writeFileSync(join(dir, "patch.diff"), diff);
  writeFileSync(join(ctx.root, ".factory/runs", run, "result.json"), JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`] }));
};
const verdictFile = (ctx: Ctx, score: number, citation: string) => {
  const p = join(ctx.root, `verdict-${score}-${citation.length}.json`);
  writeFileSync(p, JSON.stringify({ criteria: [{ id: "R1", score, citation }] }));
  return p;
};
const events = (ctx: Ctx) => readEvents(ctx);
const task = (ctx: Ctx) => replay(events(ctx)).tasks["p1.build"]!;

const VERBS = ["guide", "validate", "init", "import-workflows", "plan", "approve", "autonomy", "next", "submit", "verify", "release", "run-loop", "doctor", "exec", "render", "board", "resume", "stats", "score", "history", "lessons", "migrate", "unlock", "watch", "pending"];
for (const flag of ["--version", "-v"]) test(`${flag} prints package version`, async () => {
  const r = await cli(mkCtx(), flag);
  expect(r.code).toBe(0);
  expect(r.out).toBe(`efk ${pkg.version}\n`);
  expect(r.err).toBe("");
});
for (const flag of ["--help", "-h"]) test(`${flag} lists all verbs`, async () => {
  const r = await cli(mkCtx(), flag);
  expect(r.code).toBe(0);
  for (const v of VERBS) expect(r.out).toMatch(new RegExp(`^  ${v}\\b`, "m"));
});
test("unknown flag -> JSON USAGE on stderr", async () => {
  const r = await cli(mkCtx(), "--bogus");
  expect(r.code).not.toBe(0);
  expect(errCode(r)).toBe("USAGE");
  expect(r.out).toBe("");
});

test("guide prints START-HERE.md", async () => {
  const r = await cli(mkCtx(), "guide");
  expect(r.code).toBe(0);
  expect(r.out).toBe(readFileSync(join(import.meta.dir, "../START-HERE.md"), "utf8"));
});

test("init --example creates a factory", async () => {
  const ctx = mkCtx();
  const r = await cli(ctx, "init", "--example", "content-marketing");
  expect(r.code).toBe(0);
  expect(existsSync(join(ctx.root, ".factory", "efk.yaml"))).toBe(true);
  expect(existsSync(join(ctx.root, ".factory", "checks", "post-rules.ts"))).toBe(true);
  expect(existsSync(join(ctx.root, ".factory", "config", "factory.yaml"))).toBe(true);
  expect(existsSync(join(ctx.root, ".factory", "config", "checks", "post-rules.ts"))).toBe(true);
});

describe("interpolate", () => {
  test("AC-1: {model} is shell-quoted", () => {
    expect(interpolate("x --model {model}", {
      capsule_path: "",
      run_dir: "",
      artifacts_dir: "",
      root: "",
      model: "github-copilot/gpt-5.3-codex",
    })).toBe("x --model 'github-copilot/gpt-5.3-codex'");
  });

  test("AC-1: apostrophes in {model} are escaped safely", () => {
    expect(interpolate("x --model {model}", {
      capsule_path: "",
      run_dir: "",
      artifacts_dir: "",
      root: "",
      model: "o'hai",
    })).toBe("x --model 'o'\\''hai'");
  });
});

test("old event logs without approval metadata still replay", async () => {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  writeFileSync(join(ctx.root, ".factory/events.jsonl"), readFileSync("test/fixtures/watch/s1s2.events.jsonl", "utf8"));
  expect(() => readEventsAt(join(ctx.root, ".factory/events.jsonl"))).not.toThrow();
  const boardJson = (await cli(ctx, "board")).out;
  const resumed = (await cli(ctx, "resume")).out;
  expect(resumed).toBe(boardJson);
});

test("old logs with blocked tasks still replay and keep blocked state", async () => {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  writeFileSync(join(ctx.root, ".factory/events.jsonl"), readFileSync("test/fixtures/watch/fail-loop.events.jsonl", "utf8"));
  const board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string }> };
  expect(Object.values(board.tasks).some((t) => t.status === "blocked_founder" || t.status === "blocked")).toBe(true);
});

test("replay handles blocked_human and revised-plan requeue", () => {
  const run = "p1.build-a1";
  const rows = [
    env(1, "task_queued", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", tier: "HUMAN", status: "queued", plan_sha256: "a" }),
    env(2, "claimed", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", tier: "HUMAN", status: "claimed", attempt: 1, run_id: run }),
    env(3, "blocked_human", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", tier: "HUMAN", status: "blocked_human", attempt: 1, run_id: run }),
    env(4, "task_queued", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", tier: "HUMAN", status: "queued", plan_sha256: "b" }),
  ];
  const t = replay(rows).tasks["p1.build"];
  expect(t?.status).toBe("queued");
  expect(t?.attempt_base).toBe(1);
});

describe("plan integrity (AC-7)", () => {
  for (const verb of ["next", "submit", "verify", "release"]) {
    test(`${verb} refuses an edited plan`, async () => {
      const ctx = await started();
      const { run_id } = await pull(ctx);
      produce(ctx, run_id, PASS);
      if (verb !== "next") await cli(ctx, "submit", run_id); // reach submitted before editing
      if (verb === "release") {
        await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "see methodology.md"));
      }
      if (verb === "next") {
        // next needs a queued task: end the attempt first via a new claim-free path
        const c2 = await started();
        writeFileSync(join(c2.root, ".factory/plans/p1.yaml"), `${readFileSync(join(c2.root, ".factory/plans/p1.yaml"), "utf8")}# edit\n`);
        expect(errCode(await cli(c2, "next", "--role", "engineer"))).toBe("PLAN_CHANGED_SINCE_APPROVAL");
        return;
      }
      writeFileSync(join(ctx.root, ".factory/plans/p1.yaml"), `${readFileSync(join(ctx.root, ".factory/plans/p1.yaml"), "utf8")}# edit\n`);
      const args = verb === "submit" ? ["submit", run_id] : verb === "verify" ? ["verify", run_id, "--verdict", verdictFile(ctx, 1, "x")] : ["release", run_id];
      if (verb === "submit") {
        // submit needs a claimed run: use a fresh one
        const c3 = await started();
        const r3 = await pull(c3);
        produce(c3, r3.run_id, PASS);
        writeFileSync(join(c3.root, ".factory/plans/p1.yaml"), `${readFileSync(join(c3.root, ".factory/plans/p1.yaml"), "utf8")}# edit\n`);
        expect(errCode(await cli(c3, "submit", r3.run_id))).toBe("PLAN_CHANGED_SINCE_APPROVAL");
        return;
      }
      expect(errCode(await cli(ctx, ...args))).toBe("PLAN_CHANGED_SINCE_APPROVAL");
    });
  }
});

describe("tamper (AC-8) and failure table (AC-17)", () => {
  test("rubric edit after next -> TAMPER_DETECTED, attempt ended, event logged", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    writeFileSync(join(ctx.root, ".factory/runs", run_id, "rubric.json"), "{}");
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("TAMPER_DETECTED");
    expect(events(ctx).some((e) => e.event === "TAMPER_DETECTED")).toBe(true);
    expect(task(ctx).status).toBe("queued");
  });
  test("check file edit after next -> TAMPER_DETECTED", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, FAIL);
    writeFileSync(join(ctx.root, ".factory/checks/tests-pass.ts"), "process.exit(0)");
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("TAMPER_DETECTED");
  });
  test("RESULT_INVALID: missing result.json -> queued", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("RESULT_INVALID");
    expect(task(ctx).status).toBe("queued");
    expect(task(ctx).last_error).toBe("RESULT_INVALID");
  });
  test("RESULT_INVALID: bad shape -> queued", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    writeFileSync(join(ctx.root, ".factory/runs", run_id, "result.json"), '{"nope":1}');
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("RESULT_INVALID");
  });

  test("RESULT_INVALID: malformed usage in result.json ends attempt", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    writeFileSync(
      join(ctx.root, ".factory/runs", run_id, "result.json"),
      JSON.stringify({ summary: "ok", artifacts: [], usage: { input_tokens: -1, output_tokens: 1, cost_usd: 0, source: "self" } }),
    );
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("RESULT_INVALID");
    expect(task(ctx).status).toBe("queued");
    expect(task(ctx).last_error).toBe("RESULT_INVALID");
  });
  test("CLAIM_EXPIRED at any CLI call -> queued", async () => {
    let now = Date.now();
    const ctx = await started({ now: () => new Date(now) });
    await pull(ctx);
    now += 3601 * 1000;
    await cli(ctx, "board");
    expect(task(ctx).status).toBe("queued");
    expect(events(ctx).some((e) => e.event === "CLAIM_EXPIRED" && e.error_code === "CLAIM_EXPIRED")).toBe(true);
  });
  test("CHECK_TIMEOUT -> verified_fail", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => ((d.checks as Record<string, unknown>[])[0]!.command = "sleep 5"), ));
    // timeout_sec is 20 in the fixture; shrink it
    const cfgPath = join(ctx.root, ".factory/efk.yaml");
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace('"timeout_sec": 20', '"timeout_sec": 1'));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    await cli(ctx, "submit", run_id);
    await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "cited"));
    expect(events(ctx).find((e) => e.event === "verified_fail")?.error_code).toBe("CHECK_TIMEOUT");
  });

  test("verify ignores malformed usage in review.json", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    await cli(ctx, "submit", run_id);

    const reviewPath = join(ctx.root, ".factory/runs", run_id, "review.json");
    writeFileSync(reviewPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "ok" }], usage: { input_tokens: -2 } }));
    const out = await cli(ctx, "verify", run_id, "--verdict", reviewPath);
    expect(out.code).toBe(0);

    const ev = events(ctx).find((e) => e.event === "verified_pass" && e.run_id === run_id);
    expect(ev).toBeDefined();
    expect(ev?.input_tokens).toBeUndefined();
    expect(ev?.usage_source).toBeUndefined();
  });
  const readyForRelease = async (releaseCommand: string) => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.release = { command: releaseCommand })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    await cli(ctx, "submit", run_id);
    await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "cited"));
    return { ctx, run_id };
  };

  test("release.command exit 10 -> released with merged_externally", async () => {
    const { ctx, run_id } = await readyForRelease("exit 10");
    mkdirSync(join(ctx.root, ".factory/artifacts", run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/artifacts", run_id, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
    writeFileSync(join(ctx.root, ".factory/runs", run_id, "verified-head.json"), JSON.stringify({ head_sha: "a".repeat(40) }));
    expect((await cli(ctx, "release", run_id)).code).toBe(0);
    expect(task(ctx).status).toBe("released");
    const ev = events(ctx).at(-1)!;
    expect(ev.event).toBe("released");
    expect(ev.merged_externally).toBe(true);
    expect(ev.head_matches).toBe(true);
    expect(ev.error_code).toBeNull();
    const resumed = (await cli(ctx, "resume")).out;
    const boardJson = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    expect(resumed).toBe(boardJson);
  });

  test("release.command exit 10 with mismatched head -> MERGED_UNVERIFIED_HEAD", async () => {
    const { ctx, run_id } = await readyForRelease("exit 10");
    mkdirSync(join(ctx.root, ".factory/artifacts", run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/artifacts", run_id, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
    writeFileSync(join(ctx.root, ".factory/runs", run_id, "verified-head.json"), JSON.stringify({ head_sha: "b".repeat(40) }));
    expect((await cli(ctx, "release", run_id)).code).toBe(0);
    const ev = events(ctx).at(-1)!;
    expect(ev.event).toBe("released");
    expect(ev.merged_externally).toBe(true);
    expect(ev.head_matches).toBe(false);
    expect(ev.error_code).toBe("MERGED_UNVERIFIED_HEAD");
  });

  test("release.command exit 11 -> submitted + reverify; one review_failed after reverify does not block", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.release = { command: "exit 11" })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    await cli(ctx, "submit", run_id);

    // A prior reviewer failure before verify should not count after reverify.
    expect(reviewFailed(ctx, run_id, "REVIEW_INVALID").blocked).toBe(false);

    await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "cited"));
    expect((await cli(ctx, "release", run_id)).code).toBe(0);
    expect(task(ctx).status).toBe("submitted");
    expect(events(ctx).at(-1)?.event).toBe("reverify");
    const resumed = (await cli(ctx, "resume")).out;
    const boardJson = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    expect(resumed).toBe(boardJson);

    const nextReviewer = await pull(ctx, "reviewer");
    expect(nextReviewer.run_id).toBe(run_id);

    expect(reviewFailed(ctx, run_id, "REVIEW_INVALID").blocked).toBe(false);
    expect(task(ctx).status).toBe("submitted");
  });

  test("RELEASE_HOOK_FAILED -> blocked", async () => {
    const { ctx, run_id } = await readyForRelease("exit 3");
    expect(errCode(await cli(ctx, "release", run_id))).toBe("RELEASE_HOOK_FAILED");
    expect(task(ctx).status).toBe("blocked");
  });
  test("EVENT_LOG_CORRUPT refuses mutations", async () => {
    const ctx = await started();
    writeFileSync(join(ctx.root, ".factory/events.jsonl"), `${readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")}{not json\n`);
    const r = await cli(ctx, "next", "--role", "engineer");
    expect(errCode(r)).toBe("EVENT_LOG_CORRUPT");
    expect(r.code).toBe(1);
  });
});

describe("requires_pr (submit PR guard)", () => {
  const SHA = "a".repeat(40);
  const prStarted = async (requiresPr: boolean) => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      const roles = d.roles as Record<string, unknown>[];
      roles.find((r) => r.id === "engineer")!.requires_pr = requiresPr;
    }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    return ctx;
  };
  const prRel = (run: string) => `.factory/artifacts/${run}/pr.json`;
  const withPr = (ctx: Ctx, run: string, pr: unknown, list = true) => {
    produce(ctx, run, PASS);
    if (pr === undefined) return;
    writeFileSync(join(ctx.root, prRel(run)), typeof pr === "string" ? pr : JSON.stringify(pr));
    if (!list) return;
    const rp = join(ctx.root, ".factory/runs", run, "result.json");
    const r = JSON.parse(readFileSync(rp, "utf8")) as { summary: string; artifacts: string[] };
    r.artifacts.push(prRel(run));
    writeFileSync(rp, JSON.stringify(r));
  };
  const bad: [string, unknown][] = [
    ["missing", undefined],
    ["not JSON", "{nope"],
    ["number 0", { number: 0, branch: "efk/x", head_sha: SHA }],
    ["number non-integer", { number: 1.5, branch: "efk/x", head_sha: SHA }],
    ["number string", { number: "7", branch: "efk/x", head_sha: SHA }],
    ["branch main", { number: 7, branch: "main", head_sha: SHA }],
    ["branch empty", { number: 7, branch: "", head_sha: SHA }],
    ["branch whitespace", { number: 7, branch: "  ", head_sha: SHA }],
    ["branch surrounding whitespace", { number: 7, branch: " efk/x ", head_sha: SHA }],
    ["head_sha short", { number: 7, branch: "efk/x", head_sha: "abc" }],
    ["head_sha 40 non-hex", { number: 7, branch: "efk/x", head_sha: "g".repeat(40) }],
    ["head_sha uppercase", { number: 7, branch: "efk/x", head_sha: "A".repeat(40) }],
  ];
  for (const [name, pr] of bad)
    test(`requires_pr: ${name} -> RESULT_INVALID, queued`, async () => {
      const ctx = await prStarted(true);
      const { run_id } = await pull(ctx);
      withPr(ctx, run_id, pr);
      expect(errCode(await cli(ctx, "submit", run_id))).toBe("RESULT_INVALID");
      expect(task(ctx).status).toBe("queued");
      expect(task(ctx).last_error).toBe("RESULT_INVALID");
    });
  test("requires_pr: valid pr.json not listed in result.json -> RESULT_INVALID", async () => {
    const ctx = await prStarted(true);
    const { run_id } = await pull(ctx);
    withPr(ctx, run_id, { number: 7, branch: "efk/x", head_sha: SHA }, false);
    expect(errCode(await cli(ctx, "submit", run_id))).toBe("RESULT_INVALID");
    expect(task(ctx).status).toBe("queued");
    expect(task(ctx).last_error).toBe("RESULT_INVALID");
  });
  test("requires_pr: valid + listed pr.json -> submitted", async () => {
    const ctx = await prStarted(true);
    const { run_id } = await pull(ctx);
    withPr(ctx, run_id, { number: 7, branch: "efk/x", head_sha: SHA });
    expect((await cli(ctx, "submit", run_id)).code).toBe(0);
    expect(task(ctx).status).toBe("submitted");
  });
  test("requires_pr: pr.json edited after submit -> verify TAMPER_DETECTED", async () => {
    const ctx = await prStarted(true);
    const { run_id } = await pull(ctx);
    withPr(ctx, run_id, { number: 7, branch: "efk/x", head_sha: SHA });
    expect((await cli(ctx, "submit", run_id)).code).toBe(0);
    writeFileSync(join(ctx.root, prRel(run_id)), JSON.stringify({ number: 8, branch: "efk/y", head_sha: SHA }));
    expect(errCode(await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "cited")))).toBe("TAMPER_DETECTED");
  });
  test("no requires_pr: missing pr.json still submits (default off)", async () => {
    const ctx = await prStarted(false);
    const { run_id } = await pull(ctx);
    withPr(ctx, run_id, undefined);
    expect((await cli(ctx, "submit", run_id)).code).toBe(0);
  });
  test("config: requires_pr non-boolean -> ROLE_INVALID", () =>
    fail((d) => { (d.roles as Record<string, unknown>[]).find((r) => r.id === "engineer")!.requires_pr = "yes"; }, "ROLE_INVALID"));
  test("config: requires_pr on non-PRODUCE role -> ROLE_INVALID", () =>
    fail((d) => { (d.roles as Record<string, unknown>[]).find((r) => r.stage === "VERIFY")!.requires_pr = true; }, "ROLE_INVALID"));
});

describe("pr-gates L1 readPr (offline rejection, no gh call)", () => {
  const SHA = "a".repeat(40);
  for (const [name, pr] of [
    ["number 0", { number: 0, branch: "efk/x", head_sha: SHA }],
    ["branch main", { number: 7, branch: "main", head_sha: SHA }],
  ] as const)
    test(`pr-gates: ${name} -> exit 1 PR_JSON_INVALID`, () => {
      const ctx = mkCtx();
      const dir = join(ctx.root, "art"); const run = join(ctx.root, "run");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pr.json"), JSON.stringify(pr));
      const bin = join(ctx.root, "bin"); mkdirSync(bin, { recursive: true });
      const marker = join(ctx.root, "gh-called");
      writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch ${marker}\nexit 97\n`, { mode: 0o755 });
      const r = spawnSync("bun", [join(import.meta.dir, "../.factory/config/checks/pr-gates.ts")], {
        cwd: ctx.root, encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EFK_ARTIFACTS_DIR: dir, EFK_RUN_DIR: run, EFK_RUN_ID: "r1" },
      });
      expect(r.status).toBe(1);
      expect(readFileSync(join(run, "pr-gates.log"), "utf8")).toContain("PR_JSON_INVALID");
      expect(existsSync(marker)).toBe(false);
    });

  test("pr-gates: base not main -> exit 1 BASE_NOT_MAIN (no clone)", () => {
    const ctx = mkCtx();
    const dir = join(ctx.root, "art"); const run = join(ctx.root, "run");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: SHA }));
    const bin = join(ctx.root, "bin"); mkdirSync(bin, { recursive: true });
    const gitMarker = join(ctx.root, "git-called");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '{"headRefOid":"${SHA}","headRefName":"efk/x","baseRefName":"efk/parent","state":"OPEN","isDraft":false}'\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch ${gitMarker}\nexit 98\n`, { mode: 0o755 });
    const r = spawnSync("bun", [join(import.meta.dir, "../.factory/config/checks/pr-gates.ts")], {
      cwd: ctx.root, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EFK_ARTIFACTS_DIR: dir, EFK_RUN_DIR: run, EFK_RUN_ID: "r1" },
    });
    expect(r.status).toBe(1);
    expect(readFileSync(join(run, "pr-gates.log"), "utf8")).toContain("BASE_NOT_MAIN");
    expect(existsSync(gitMarker)).toBe(false);
  });

  test("pr-gates: branch mismatch -> exit 1 BRANCH_MISMATCH (no clone)", () => {
    const ctx = mkCtx();
    const dir = join(ctx.root, "art"); const run = join(ctx.root, "run");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: SHA }));
    const bin = join(ctx.root, "bin"); mkdirSync(bin, { recursive: true });
    const gitMarker = join(ctx.root, "git-called");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '{"headRefOid":"${SHA}","headRefName":"other","state":"OPEN","isDraft":false}'\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch ${gitMarker}\nexit 98\n`, { mode: 0o755 });
    const r = spawnSync("bun", [join(import.meta.dir, "../.factory/config/checks/pr-gates.ts")], {
      cwd: ctx.root, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EFK_ARTIFACTS_DIR: dir, EFK_RUN_DIR: run, EFK_RUN_ID: "r1" },
    });
    expect(r.status).toBe(1);
    expect(readFileSync(join(run, "pr-gates.log"), "utf8")).toContain("BRANCH_MISMATCH");
    expect(existsSync(gitMarker)).toBe(false);
  });
});

describe("verdict (AC-9), lineage (AC-11), isolation (AC-12), tier (AC-10)", () => {
  const verdictOutcome = async (report: { passed: number; failed: number }, score: number, citation: string) => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, report);
    await cli(ctx, "submit", run_id);
    const r = await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, score, citation));
    return (JSON.parse(r.out) as { pass: boolean }).pass;
  };
  test("L1 exit 1 -> fail", async () => expect(await verdictOutcome(FAIL, 1, "ok")).toBe(false));
  test("L2 score 0 -> fail", async () => expect(await verdictOutcome(PASS, 0, "ok")).toBe(false));
  test("score 1 with blank citation -> fail", async () => expect(await verdictOutcome(PASS, 1, "  ")).toBe(false));
  test("all good -> pass", async () => expect(await verdictOutcome(PASS, 1, "methodology.md:12")).toBe(true));
  test("patch adding an env file fails L1", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS, "+++ b/" + ".en" + "v.local\n");
    await cli(ctx, "submit", run_id);
    expect(JSON.parse((await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "ok"))).out).pass).toBe(false);
  });
  test("2 x verified_fail -> blocked_human and next skips it", async () => {
    const ctx = await started();
    for (const n of [1, 2]) {
      const { run_id } = await pull(ctx);
      expect(run_id.endsWith(`-a${n}`)).toBe(true);
      produce(ctx, run_id, FAIL);
      if (n === 2) {
        const resultPath = join(ctx.root, ".factory/runs", run_id, "result.json");
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { summary: string; artifacts: string[] };
        writeFileSync(resultPath, JSON.stringify({ ...result, responses: [{ id: "L1:tests-pass", action: "FIX", note: "fixed failing check" }] }));
      }
      await cli(ctx, "submit", run_id);
      await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "ok"));
    }
    expect(task(ctx).status).toBe("blocked_human");
    expect((await pull(ctx)).task).toBeNull();
  });
  test("verifier capsule never contains producer progress", async () => {
    const ctx = await started();
    const { run_id } = await pull(ctx);
    produce(ctx, run_id, PASS);
    writeFileSync(join(ctx.root, ".factory/runs", run_id, "progress.md"), "PRODUCER_SENTINEL_7f3");
    await cli(ctx, "submit", run_id);
    const v = await pull(ctx, "reviewer");
    const cap = readFileSync(join(ctx.root, v.capsule), "utf8");
    expect(cap).not.toContain("PRODUCER_SENTINEL_7f3");
    expect(cap).not.toContain("Notes go in progress.md");
    expect(cap).toContain("test-report.json");
  });
  test("tier floor: plan AUTO + role rule FOUNDER -> board tier HUMAN", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "FOUNDER" }] })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    expect(task(ctx).tier).toBe("HUMAN");
  });
  test("tier floor: plan AUTO + role rule HUMAN -> board tier HUMAN", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");
    expect(task(ctx).tier).toBe("HUMAN");
  });
  test("plan tier HUMAN parses and queues at HUMAN", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx));
    await cli(ctx, "plan", "add", writePlan(ctx, "p.yaml", (s) => s.replace("tier: AUTO", "tier: HUMAN")));
    await cli(ctx, "approve", "p1");
    expect(task(ctx).tier).toBe("HUMAN");
  });
  test("tier floor never lowers a plan tier", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "REVIEWED" }] })));
    await cli(ctx, "plan", "add", writePlan(ctx, "p.yaml", (s) => s.replace("tier: AUTO", "tier: FOUNDER")));
    await cli(ctx, "approve", "p1");
    expect(task(ctx).tier).toBe("HUMAN");
  });
  test("FOUNDER release needs the challenge", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "wrong") });
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "FOUNDER" }] })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    const ok = { ...ctx, prompter: fakePrompter(echoPhrase) };
    await cli(ok, "approve", "p1");
    const { run_id } = await pull(ok);
    produce(ok, run_id, PASS);
    await cli(ok, "submit", run_id);
    await cli(ok, "verify", run_id, "--verdict", verdictFile(ok, 1, "ok"));
    expect(errCode(await cli(ctx, "release", run_id))).toBe("APPROVAL_CHALLENGE_FAILED");
    expect(task(ok).status).toBe("verified_pass");
    expect((await cli(ok, "release", run_id)).code).toBe(0);
    expect(task(ok).status).toBe("released");
  });

  test("HUMAN release needs the challenge", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "wrong") });
    await cli(ctx, "init", "--from", draft(ctx, (d) => (d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] })));
    await cli(ctx, "plan", "add", writePlan(ctx));
    const ok = { ...ctx, prompter: fakePrompter(echoPhrase) };
    await cli(ok, "approve", "p1");
    const { run_id } = await pull(ok);
    produce(ok, run_id, PASS);
    await cli(ok, "submit", run_id);
    await cli(ok, "verify", run_id, "--verdict", verdictFile(ok, 1, "ok"));
    expect(errCode(await cli(ctx, "release", run_id))).toBe("APPROVAL_CHALLENGE_FAILED");
    expect(task(ok).status).toBe("verified_pass");
    expect((await cli(ok, "release", run_id)).code).toBe(0);
    expect(task(ok).status).toBe("released");
  });

  test("FOUNDER release can use chat approval on chat factories", async () => {
    await withUnsetWorkerEnv(async () => {
      const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
      await cli(ctx, "init", "--from", draft(ctx, (d) => {
        d.approval = "chat";
        d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "FOUNDER" }] };
      }));
      await cli(ctx, "plan", "add", writePlan(ctx));
      await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes ship", "--confirm", await confirmFor(ctx, "plan", "p1"));
      const { run_id } = await pull(ctx);
      produce(ctx, run_id, PASS);
      await cli(ctx, "submit", run_id);
      await cli(ctx, "verify", run_id, "--verdict", verdictFile(ctx, 1, "ok"));

      expect(errCode(await cli(ctx, "release", run_id))).toBe("APPROVAL_REQUIRES_TTY");
      expect((await cli(ctx, "release", run_id, "--by-chat", "--quote", "founder says yes", "--confirm", await confirmFor(ctx, "release", run_id))).code).toBe(0);
      const released = readEvents(ctx).filter((e) => e.event === "released").at(-1);
      expect(released?.approved_via).toBe("chat");
      expect(task(ctx).status).toBe("released");
    });
  });
});

describe("retry feedback", () => {
  test("attempt 2 capsule includes failed L2/L1 only, citations scrubbed, and never leaks progress.md", async () => {
    const ctx = await started({}, (s) =>
      s.replace(
        "rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }",
        "rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }\n      - { id: R2, criterion: Failing criterion for retry context. }",
      ),
    );
    const r1 = await pull(ctx);
    produce(ctx, r1.run_id, FAIL);
    writeFileSync(join(ctx.root, ".factory/runs", r1.run_id, "progress.md"), "PROGRESS_SECRET_SENTINEL");
    await cli(ctx, "submit", r1.run_id);
    const v = join(ctx.root, "v-retry.json");
    writeFileSync(v, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "ok" }, { id: "R2", score: 0, citation: `token=${"a".repeat(32)}` }] }));
    await cli(ctx, "verify", r1.run_id, "--verdict", v);

    const r2 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, r2.capsule), "utf8");
    expect(cap).toContain("## Previous attempt (p1.build-a1)");
    expect(cap).toContain("- L2:R2: token=[REDACTED]");
    expect(cap).toContain("- L1:tests-pass: exit 1");
    expect(cap).not.toContain("- R1: ok");
    expect(cap).not.toContain("PROGRESS_SECRET_SENTINEL");
  });

  test("continue.json is written only when previous pr.json has a non-empty branch", async () => {
    const withBranch = await started();
    const r1 = await pull(withBranch);
    mkdirSync(join(withBranch.root, ".factory/artifacts", r1.run_id), { recursive: true });
    writeFileSync(join(withBranch.root, ".factory/artifacts", r1.run_id, "pr.json"), JSON.stringify({ number: 1, branch: "x", head_sha: "0".repeat(40) }));
    expect(errCode(await cli(withBranch, "submit", r1.run_id))).toBe("RESULT_INVALID");
    const r2 = await pull(withBranch);
    const cont2 = join(withBranch.root, ".factory/runs", r2.run_id, "continue.json");
    expect(existsSync(cont2)).toBe(true);
    expect(readFileSync(cont2, "utf8")).toContain('"branch":"x"');
    expect(readFileSync(join(withBranch.root, r2.capsule), "utf8")).toContain("Continue on branch x (already checked out) and its PR #1: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #1 is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.");

    const emptyBranch = await started();
    const e1 = await pull(emptyBranch);
    mkdirSync(join(emptyBranch.root, ".factory/artifacts", e1.run_id), { recursive: true });
    writeFileSync(join(emptyBranch.root, ".factory/artifacts", e1.run_id, "pr.json"), JSON.stringify({ number: 1, branch: "", head_sha: "0".repeat(40) }));
    expect(errCode(await cli(emptyBranch, "submit", e1.run_id))).toBe("RESULT_INVALID");
    const e2 = await pull(emptyBranch);
    expect(existsSync(join(emptyBranch.root, ".factory/runs", e2.run_id, "continue.json"))).toBe(false);
    expect(readFileSync(join(emptyBranch.root, e2.capsule), "utf8")).not.toContain("Continue from branch");
  });

  test("attempt 2 with no verdict reports previous error code", async () => {
    const ctx = await started();
    const r1 = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", r1.run_id))).toBe("RESULT_INVALID");
    const r2 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, r2.capsule), "utf8");
    expect(cap).toContain("## Previous attempt (p1.build-a1)");
    expect(cap).toContain("- ERR:RESULT_INVALID: ended without a verdict");
  });
});

describe("concurrency (AC-14)", () => {
  test("live-PID lock -> BOARD_LOCKED exit 75", async () => {
    const ctx = await started();
    writeFileSync(join(ctx.root, ".factory/lock"), JSON.stringify({ pid: process.pid, started_at: "x" }));
    const r = await cli(ctx, "next", "--role", "engineer");
    expect(r.code).toBe(75);
    expect(errCode(r)).toBe("BOARD_LOCKED");
  });
  test("stale version -> STATE_VERSION_CONFLICT", async () => {
    const ctx = await started();
    const r = await cli(ctx, "next", "--role", "engineer", "--expect-version", "1");
    expect(errCode(r)).toBe("STATE_VERSION_CONFLICT");
  });
  test("current version succeeds", async () => {
    const ctx = await started();
    const v = replay(events(ctx)).state_version;
    expect((await cli(ctx, "next", "--role", "engineer", "--expect-version", String(v))).code).toBe(0);
  });
  test("dead-PID lock -> LOCK_RECOVERED then success", async () => {
    const ctx = await started();
    const before = replay(events(ctx)).state_version;
    writeFileSync(join(ctx.root, ".factory/lock"), JSON.stringify({ pid: 2 ** 22 + 12345, started_at: "x" }));
    const r = await cli(ctx, "next", "--role", "engineer");
    expect(r.code).toBe(0);
    const ev = events(ctx);
    const rec = ev.find((e) => e.event === "LOCK_RECOVERED")!;
    expect(rec.state_version).toBe(before); // non-mutating
    expect(existsSync(join(ctx.root, ".factory/lock"))).toBe(false);
  });
});

describe("scrub (AC-16) and envelope (AC-13)", () => {
  test("secrets redacted", () => {
    expect(scrubString("sk-test1234567890abcdef1234567890ab")).toBe("[REDACTED]");
    expect(scrubString("AKIAABCDEFGHIJKLMNOP")).toBe("[REDACTED]");
    expect(scrubString("ghp_abcdefghijklmnopqrstuvwxyz")).toBe("[REDACTED]");
    expect(scrubString("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).toBe("[REDACTED]");
    expect(scrubString("xoxb-1234567890-abcdef")).toBe("[REDACTED]");
    expect(scrubString(`token=${"a".repeat(32)}`)).toBe("token=[REDACTED]");
    expect(scrubString("token=short")).toBe("token=short");
  });
  test("event written with a secret is stored redacted", () => {
    const e = buildEvent(undefined, mkCtx(), { event: "plan_added", plan_id: "sk-test1234567890abcdef1234567890ab" });
    expect(e.plan_id).toBe("[REDACTED]");
  });
  test("irrelevant fields are null, never omitted", () => {
    const e = buildEvent(undefined, mkCtx(), { event: "plan_added" });
    expect(Object.keys(e).length).toBeGreaterThanOrEqual(29);
    expect(validateEvent(e)).toBeNull();
    expect(validateEvent({ ...e, seq: "1" })).toBe("seq");
  });
  test("replay is a pure function of events", async () => {
    const ctx = await started();
    const ev = events(ctx);
    expect(replay(ev)).toEqual(replay(ev));
  });
});
