import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { buildEvent, readEvents, validateEvent } from "../src/events";
import { replay } from "../src/replay";
import { reviewFailed } from "../src/commands/work";
import { cli, draft, echoPhrase, errCode, fakePrompter, mkCtx } from "./helpers";

const CLI = join(import.meta.dir, "../src/cli.ts");

async function initOnly() {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  return ctx;
}

async function setupApproved() {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  const plan = join(ctx.root, "plan.yaml");
  writeFileSync(plan, "id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: build\n    checks: [tests-pass]\n    rubric:\n      - { id: R1, criterion: ok }\n");
  await cli(ctx, "plan", "add", plan);
  await cli(ctx, "approve", "p1");
  return ctx;
}

function withEnv(key: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  return fn().finally(() => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  });
}

function runShell(cwd: string, command: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("sh", ["-lc", command], { cwd });
    let stderr = "";
    p.stderr.on("data", (d) => { stderr += String(d); });
    p.on("close", (code) => resolve({ code, stderr }));
  });
}

async function setupResumeCtx() {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  const plan = join(ctx.root, "plan.yaml");
  writeFileSync(
    plan,
    [
      "id: p1",
      "tier: AUTO",
      "tasks:",
      "  - id: build",
      "    role: engineer",
      "    description: build",
      "    checks: []",
      "    rubric:",
      "      - { id: R1, criterion: ok }",
      "",
    ].join("\n"),
  );
  await cli(ctx, "plan", "add", plan);
  await cli(ctx, "approve", "p1");
  return { ctx, plan };
}

async function submitRun(ctx: ReturnType<typeof mkCtx>, run: string) {
  const artifactRel = `.factory/artifacts/${run}/a.txt`;
  writeFileSync(join(ctx.root, artifactRel), "ok\n");
  const result: Record<string, unknown> = { summary: "ok", artifacts: [artifactRel] };
  const capsulePath = join(ctx.root, ".factory", "runs", run, "capsule.md");
  const retryIds = readFileSync(capsulePath, "utf8")
    .split("\n")
    .map((line) => /^- ([A-Z0-9]+:[^:]+): /.exec(line)?.[1] ?? null)
    .filter((id): id is string => id !== null);
  if (retryIds.length > 0) {
    result.responses = retryIds.map((id) => ({ id, action: "FIX", note: "addressed retry failure" }));
  }
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), `${JSON.stringify(result)}\n`);
  const s = await cli(ctx, "submit", run);
  expect(s.code).toBe(0);
}

async function failVerifyAttempt(ctx: ReturnType<typeof mkCtx>): Promise<string> {
  const next = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const run = next.run_id;
  await submitRun(ctx, run);
  const verdict = join(ctx.root, `.factory/runs/${run}/review.json`);
  writeFileSync(verdict, '{"criteria":[{"id":"R1","score":0,"citation":"nope"}]}\n');
  const v = await cli(ctx, "verify", run, "--verdict", verdict);
  expect(v.code).toBe(0);
  return run;
}

describe("history/v2 behaviors", () => {
  test("AC-1: v2 envelope fields + validateEvent rejects missing required fields", async () => {
    const ctx = mkCtx();
    const e = buildEvent(undefined, ctx, { event: "plan_added", plan_id: "p1", tier: "AUTO" });
    expect(e.v).toBe(2);
    expect(e.actor).toEqual({ kind: "agent", id: "test", session: "test-session" });
    expect(e.op_id).toBe("");
    expect(e.parent_version).toBe(0);

    const missing = (field: "v" | "actor" | "op_id" | "parent_version") => {
      const copy = { ...e } as Record<string, unknown>;
      delete copy[field];
      return validateEvent(copy);
    };
    expect(missing("v")).toBe("v");
    expect(missing("actor")).toBe("actor");
    expect(missing("op_id")).toBe("op_id");
    expect(missing("parent_version")).toBe("parent_version");

    const withUsage = { ...e, input_tokens: 1, output_tokens: 2, cost_usd: 0.5, usage_source: "estimate" };
    expect(validateEvent(withUsage)).toBeNull();
    expect(validateEvent({ ...e, input_tokens: -1 })).toBe("input_tokens");
  });

  test("AC-2: idempotent retry for next and approve by op-id", async () => {
    const ctx = await setupApproved();
    const r1 = await cli(ctx, "next", "--role", "engineer", "--op-id", "claim-op", "--json");
    const r2 = await cli(ctx, "next", "--role", "engineer", "--op-id", "claim-op", "--json");
    const j1 = JSON.parse(r1.out) as { run_id: string };
    const j2 = JSON.parse(r2.out) as { run_id: string; duplicate?: boolean };
    expect(j2.run_id).toBe(j1.run_id);
    expect(j2.duplicate).toBe(true);
    expect(readEvents(ctx).filter((e) => e.event === "claimed" && e.op_id === "claim-op")).toHaveLength(1);

    const ctx2 = await initOnly();
    const plan2 = join(ctx2.root, "plan.yaml");
    writeFileSync(plan2, "id: p1\ntasks:\n  - { id: build, role: engineer }\n");
    await cli(ctx2, "plan", "add", plan2);
    const a1 = await cli(ctx2, "approve", "p1", "--op-id", "approve-op");
    const a2 = await cli(ctx2, "approve", "p1", "--op-id", "approve-op");
    expect(a1.code).toBe(0);
    expect(a2.code).toBe(0);
    expect(JSON.parse(a2.out).duplicate).toBe(true);
    expect(readEvents(ctx2).filter((e) => e.event === "plan_approved" && e.op_id === "approve-op")).toHaveLength(1);
  });

  test("AC-3: stale expect-version appends conflict_rejected and retry with same op-id applies", async () => {
    const ctx = await setupApproved();
    const before = JSON.parse((await cli(ctx, "board")).out) as { state_version: number };
    const stale = String(Math.max(0, before.state_version - 1));

    const bad = await cli(ctx, "next", "--role", "engineer", "--expect-version", stale, "--op-id", "conf-op");
    expect(errCode(bad)).toBe("STATE_VERSION_CONFLICT");

    const events = readEvents(ctx);
    const last = events.at(-1)!;
    expect(last.event).toBe("conflict_rejected");
    expect(last.error_code).toBe("STATE_VERSION_CONFLICT");
    expect((JSON.parse((await cli(ctx, "board")).out) as { state_version: number }).state_version).toBe(before.state_version);

    const ok = await cli(ctx, "next", "--role", "engineer", "--expect-version", String(before.state_version), "--op-id", "conf-op", "--json");
    expect(ok.code).toBe(0);
    expect((JSON.parse(ok.out) as { run_id: string }).run_id).toBeTruthy();
  });

  test("AC-4: board/next/history work from log alone; derived plan + approvals are rewritten", async () => {
    const ctx = await setupApproved();
    rmSync(join(ctx.root, ".factory", "plans"), { recursive: true, force: true });
    unlinkSync(join(ctx.root, ".factory", "approvals.json"));

    expect((await cli(ctx, "board")).code).toBe(0);
    const h = await cli(ctx, "history", "--plan", "p1");
    expect(h.code).toBe(0);
    expect(h.out).toContain("p1");
    expect((await cli(ctx, "next", "--role", "engineer")).code).toBe(0);

    expect(readFileSync(join(ctx.root, ".factory", "plans", "p1.yaml"), "utf8")).toContain("id: p1");
    expect(readFileSync(join(ctx.root, ".factory", "approvals.json"), "utf8")).toContain("plan_id");
  });

  test("AC-5: plan_revised invalidates approval; re-approve applies new role and cancels removed queued task", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      (d.roles as Array<Record<string, unknown>>).push({ id: "engineer2", stage: "PRODUCE" });
    }));

    const p1 = join(ctx.root, "plan-1.yaml");
    writeFileSync(p1, "id: p1\ntasks:\n  - { id: build, role: engineer }\n  - { id: extra, role: engineer }\n");
    await cli(ctx, "plan", "add", p1);
    await cli(ctx, "approve", "p1");

    const p2 = join(ctx.root, "plan-2.yaml");
    writeFileSync(p2, "id: p1\ntasks:\n  - { id: build, role: engineer2 }\n");
    await cli(ctx, "plan", "add", p2);
    expect(readEvents(ctx).some((e) => e.event === "plan_revised")).toBe(true);

    expect(errCode(await cli(ctx, "next", "--role", "engineer2"))).toBe("PLAN_CHANGED_SINCE_APPROVAL");

    writeFileSync(join(ctx.root, ".factory", "plans", "p1.yaml"), `${readFileSync(join(ctx.root, ".factory", "plans", "p1.yaml"), "utf8")}# edited\n`);
    expect(errCode(await cli(ctx, "next", "--role", "engineer2"))).toBe("PLAN_CHANGED_SINCE_APPROVAL");

    await cli(ctx, "approve", "p1");
    const pulled = JSON.parse((await cli(ctx, "next", "--role", "engineer2", "--json")).out) as { task: string | null };
    expect(pulled.task).toBe("p1.build");
    expect(readEvents(ctx).some((e) => e.event === "task_cancelled" && e.task_id === "p1.extra")).toBe(true);
  });

  test("AC-9: history --task keeps seq order with actor; --json returns an array", async () => {
    const ctx = await setupApproved();
    await cli(ctx, "next", "--role", "engineer");

    const t = await cli(ctx, "history", "--task", "p1.build");
    expect(t.code).toBe(0);
    const lines = t.out.trim().split("\n").filter(Boolean);
    const seqs = lines.map((line) => Number(line.split("\t")[0]));
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(lines.some((line) => line.includes("agent:"))).toBe(true);

    const j = await cli(ctx, "history", "--task", "p1.build", "--json");
    const rows = JSON.parse(j.out) as Array<Record<string, unknown>>;
    expect(Array.isArray(rows)).toBe(true);
    expect(typeof rows[0]?.actor).toBe("string");
  });

  // measured p95 19422ms x3
  test("AC-10: two processes can add 50 plans without lock recovery or lock errors", async () => {
    const ctx = await initOnly();
    const dir = mkdtempSync(join(tmpdir(), "efk-plans-"));
    const mk = (prefix: string, i: number) => {
      const p = join(dir, `${prefix}-${i}.yaml`);
      writeFileSync(p, `id: ${prefix}_${i}\ntasks:\n  - { id: build, role: engineer }\n`);
      return p;
    };
    for (let i = 1; i <= 25; i += 1) {
      mk("pa", i);
      mk("pb", i);
    }

    const cmd = (prefix: string) => `for i in $(seq 1 25); do bun '${CLI}' plan add '${dir}/${prefix}-'"$i"'.yaml' >/dev/null || exit $?; sleep 0.02; done`;
    const [a, b] = await Promise.all([runShell(ctx.root, cmd("pa")), runShell(ctx.root, cmd("pb"))]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.stderr).not.toContain("BOARD_LOCKED");
    expect(b.stderr).not.toContain("BOARD_LOCKED");

    const events = readEvents(ctx);
    const adds = events.filter((e) => e.event === "plan_added");
    expect(adds).toHaveLength(50);
    expect(events.every((e, i) => i === 0 || e.seq > events[i - 1]!.seq)).toBe(true);
    expect(events.some((e) => e.event === "LOCK_RECOVERED")).toBe(false);
  }, 59000);

  test("AC-5: blocked_human resumes only on revised plan and resets budget via attempt_base", async () => {
    const { ctx, plan } = await setupResumeCtx();

    const a1 = await failVerifyAttempt(ctx);
    const a2 = await failVerifyAttempt(ctx);
    expect(a1.endsWith("-a1")).toBe(true);
    expect(a2.endsWith("-a2")).toBe(true);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("blocked_human");

    const same = await cli(ctx, "approve", "p1");
    expect(same.code).toBe(0);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("blocked_human");

    writeFileSync(
      plan,
      [
        "id: p1",
        "tier: AUTO",
        "tasks:",
        "  - id: build",
        "    role: engineer",
        "    description: build again",
        "    checks: []",
        "    rubric:",
        "      - { id: R1, criterion: ok }",
        "",
      ].join("\n"),
    );
    await cli(ctx, "plan", "add", plan);
    await cli(ctx, "approve", "p1");

    const a3 = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    expect(a3.run_id.endsWith("-a3")).toBe(true);

    await submitRun(ctx, a3.run_id);
    const verdict = join(ctx.root, `.factory/runs/${a3.run_id}/review.json`);
    writeFileSync(verdict, '{"criteria":[{"id":"R1","score":0,"citation":"nope"}]}\n');
    await cli(ctx, "verify", a3.run_id, "--verdict", verdict);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("queued");

    await failVerifyAttempt(ctx);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("blocked_human");
  });

  test("AC-5b: review_failed budget resets after revised plan re-approval", async () => {
    const { ctx, plan } = await setupResumeCtx();
    const a1 = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    await submitRun(ctx, a1.run_id);
    reviewFailed(ctx, a1.run_id, "REVIEW_INVALID");
    reviewFailed(ctx, a1.run_id, "REVIEW_INVALID");
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("blocked_human");

    writeFileSync(
      plan,
      [
        "id: p1",
        "tier: AUTO",
        "tasks:",
        "  - id: build",
        "    role: engineer",
        "    description: build v2",
        "    checks: []",
        "    rubric:",
        "      - { id: R1, criterion: ok }",
        "",
      ].join("\n"),
    );
    await cli(ctx, "plan", "add", plan);
    await cli(ctx, "approve", "p1");

    const a2 = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    await submitRun(ctx, a2.run_id);
    const first = reviewFailed(ctx, a2.run_id, "REVIEW_INVALID");
    expect(first.blocked).toBe(false);
    expect(replay(readEvents(ctx)).tasks["p1.build"]?.status).toBe("submitted");
  });

  test("AC-5c: EFK_ACTOR env is honored", async () => {
    await withEnv("EFK_ACTOR", "agent:codex", async () => {
      const ctx = await initOnly();
      const plan = join(ctx.root, "plan.yaml");
      writeFileSync(plan, "id: p1\ntasks:\n  - { id: build, role: engineer }\n");
      const add = await cli(ctx, "plan", "add", plan);
      expect(add.code).toBe(0);
      const event = readEvents(ctx).find((e) => e.event === "plan_added");
      expect(event?.actor?.id).toBe("codex");
    });
  });

  test("AC-11: invalid actor env is rejected; interactive approve without harness records human actor", async () => {
    await withEnv("EFK_ACTOR", "bogus", async () => {
      const r = await cli(mkCtx(), "board");
      expect(errCode(r)).toBe("ACTOR_INVALID");
    });

    await withEnv("EFK_ACTOR", undefined, async () => {
      const ctx = mkCtx({ harness: null, prompter: fakePrompter(echoPhrase, true) });
      await cli(ctx, "init", "--from", draft(ctx));
      const p = join(ctx.root, "plan.yaml");
      writeFileSync(p, "id: p1\ntasks:\n  - { id: build, role: engineer }\n");
      await cli(ctx, "plan", "add", p);
      await cli(ctx, "approve", "p1");
      const approved = readEvents(ctx).find((e) => e.event === "plan_approved");
      expect(approved?.actor?.kind).toBe("human");
    });
  });
});
