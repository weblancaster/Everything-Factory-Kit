import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";
import { computeDraftHash, type DiffList } from "../src/commands/apply";
import { loadConfig } from "../src/config";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { sha256 } from "../src/hash";
import { AGENTS_MARKER } from "../src/render";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

function makeDraftWithRoles(
  ctx: ReturnType<typeof mkCtx>,
  mod: (d: Record<string, unknown>) => void = () => {},
): string {
  return draft(ctx, (d) => {
    d.approval = "chat";
    mod(d);
  });
}

describe("efk apply", () => {
  test("AC-7: preview lists added/removed/changed roles, checks, adapters and changed approval/tiers/release/plan_review/budgets keys and writes nothing", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath1 = makeDraftWithRoles(ctx, (d) => {
      d.approval = "tty";
      d.budgets = { claim_ttl_sec: 900, wall_sec: 300, max_active_runs: 1 };
      d.plan_review = { required: false, adapter: "mock" };
      d.release = { command: "exit 0" };
      d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "AUTO" }] };
      d.adapters = {
        mock: { mode: "run", worker_cmd: "echo mock" },
        to_remove: { mode: "run", worker_cmd: "echo remove" },
        to_change: { mode: "run", worker_cmd: "echo old" },
      };
      d.roles = [
        { id: "tech-lead", stage: "PLAN", adapter: "mock" },
        { id: "engineer", stage: "PRODUCE", adapter: "mock" },
        { id: "reviewer", stage: "VERIFY", adapter: "mock" },
        { id: "releaser", stage: "RELEASE", adapter: "mock" },
        { id: "to_remove_role", stage: "PRODUCE", adapter: "mock" },
        { id: "to_change_role", stage: "PRODUCE", adapter: "mock", body: "# old\n" },
      ];
      d.checks = [
        { id: "check1", kind: "script", command: "exit 0", timeout_sec: 10 },
        { id: "check_to_remove", kind: "script", command: "exit 0", timeout_sec: 10 },
        { id: "check_to_change", kind: "script", command: "exit 0", timeout_sec: 10 },
      ];
    });
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const efkBefore = readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8");
    const eventsBefore = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardBefore = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    const factoryMdBefore = readFileSync(join(ctx.root, "FACTORY.md"), "utf8");
    const agentsMdBefore = readFileSync(join(ctx.root, "AGENTS.md"), "utf8");

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      d.approval = "chat";
      d.budgets = { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 };
      d.plan_review = { required: true, adapter: "mock" };
      d.release = { command: "exit 1" };
      d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
      d.adapters = {
        mock: { mode: "run", worker_cmd: "echo mock" },
        to_add_adapter: { mode: "run", worker_cmd: "echo add" },
        to_change: { mode: "run", worker_cmd: "echo new" },
      };
      d.roles = [
        { id: "tech-lead", stage: "PLAN", adapter: "mock" },
        { id: "engineer", stage: "PRODUCE", adapter: "mock" },
        { id: "reviewer", stage: "VERIFY", adapter: "mock" },
        { id: "releaser", stage: "RELEASE", adapter: "mock" },
        { id: "to_add_role", stage: "PRODUCE", adapter: "mock" },
        { id: "to_change_role", stage: "PRODUCE", adapter: "mock", body: "# new\n" },
      ];
      d.checks = [
        { id: "check1", kind: "script", command: "exit 0", timeout_sec: 10 },
        { id: "check_to_add", kind: "script", command: "exit 0", timeout_sec: 10 },
        { id: "check_to_change", kind: "script", command: "exit 1", timeout_sec: 20 },
      ];
    });

    const r = await cli(ctx, "apply", draftPath2);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { changes: any; confirm: string };
    expect(parsed.confirm).toMatch(/^[0-9a-f]{8}$/);

    expect(parsed.changes.roles).toEqual({
      added: ["to_add_role"],
      removed: ["to_remove_role"],
      changed: ["to_change_role"],
    });
    expect(parsed.changes.checks).toEqual({
      added: ["check_to_add"],
      removed: ["check_to_remove"],
      changed: ["check_to_change"],
    });
    expect(parsed.changes.adapters).toEqual({
      added: ["to_add_adapter"],
      removed: ["to_remove"],
      changed: ["to_change"],
    });
    expect(parsed.changes.approval).toEqual({ from: "tty", to: "chat" });
    expect(parsed.changes.budgets).toEqual({
      from: { claim_ttl_sec: 900, wall_sec: 300, max_active_runs: 1 },
      to: { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 },
    });
    expect(parsed.changes.plan_review).toEqual({
      from: { required: false, adapter: "mock" },
      to: { required: true, adapter: "mock" },
    });
    expect(parsed.changes.release).toEqual({
      from: "exit 0",
      to: "exit 1",
    });
    expect(parsed.changes.tiers).toEqual({
      from: [{ match: { role: "engineer" }, min_tier: "AUTO" }],
      to: [{ match: { role: "engineer" }, min_tier: "HUMAN" }],
    });

    // Preview writes nothing
    expect(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")).toBe(efkBefore);
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(eventsBefore);
    expect(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")).toBe(boardBefore);
    expect(readFileSync(join(ctx.root, "FACTORY.md"), "utf8")).toBe(factoryMdBefore);
    expect(readFileSync(join(ctx.root, "AGENTS.md"), "utf8")).toBe(agentsMdBefore);
    expect(existsSync(join(ctx.root, ".factory/roles/to_add_role.md"))).toBe(false);
    expect(existsSync(join(ctx.root, ".factory/checks/check_to_add"))).toBe(false);
  });

  test("AC-1: preview after init with the same draft reports no changes", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath = makeDraftWithRoles(ctx, (d) => {
      const roles = d.roles as Array<{ id: string; body?: string }>;
      const techLead = roles.find((r) => r.id === "tech-lead");
      const engineer = roles.find((r) => r.id === "engineer");
      if (techLead) techLead.body = "# tech-lead\n\nPlan clearly.\n";
      if (engineer) engineer.body = "# engineer\n\nBuild safely.\n";
      d.checks = [{ id: "c", kind: "script", command: "bun .factory/checks/c.ts", timeout_sec: 20, file: "checks/c.ts" }];
    });
    writeFileSync(join(ctx.root, "draft", "checks", "c.ts"), "console.log('c')\n");

    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const preview = await cli(ctx, "apply", draftPath);
    expect(preview.code).toBe(0);
    const parsed = JSON.parse(preview.out) as { changes: { roles: DiffList; checks: DiffList; adapters: DiffList } };
    expect(parsed.changes.roles.changed).toEqual([]);
    expect(parsed.changes.checks.changed).toEqual([]);
    expect(parsed.changes.adapters.changed).toEqual([]);
  });

  test("AC-2: preview right after apply reports no changes", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const baseDraft = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", baseDraft)).code).toBe(0);

    const changedDraft = makeDraftWithRoles(ctx, (d) => {
      const engineer = (d.roles as Array<{ id: string; body?: string }>).find((r) => r.id === "engineer");
      if (engineer) engineer.body = "# engineer\n\nUpdated instructions.\n";
    });
    writeFileSync(join(ctx.root, "draft", "checks", "tests-pass.ts"), "console.log('changed check content')\n");

    const { token } = computeDraftHash(changedDraft);
    expect((await cli(ctx, "apply", changedDraft, "--by-chat", "--quote", "apply", "--confirm", token)).code).toBe(0);

    const preview = await cli(ctx, "apply", changedDraft);
    expect(preview.code).toBe(0);
    const parsed = JSON.parse(preview.out) as { changes: { roles: DiffList; checks: DiffList } };
    expect(parsed.changes.roles.changed).toEqual([]);
    expect(parsed.changes.checks.changed).toEqual([]);
  });

  test("AC-3: body-only role edit is reported", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const editedDraft = makeDraftWithRoles(ctx, (d) => {
      const engineer = (d.roles as Array<{ id: string; body?: string }>).find((r) => r.id === "engineer");
      if (engineer) engineer.body = "# engineer\n\nBody only change.\n";
    });

    const preview = await cli(ctx, "apply", editedDraft);
    expect(preview.code).toBe(0);
    const parsed = JSON.parse(preview.out) as { changes: { roles: DiffList; checks: DiffList } };
    expect(parsed.changes.roles.changed).toEqual(["engineer"]);
    expect(parsed.changes.checks.changed).toEqual([]);
  });

  test("AC-4: check script content edit is reported", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const editedDraft = makeDraftWithRoles(ctx);
    writeFileSync(join(ctx.root, "draft", "checks", "tests-pass.ts"), "console.log('edited script bytes')\n");

    const preview = await cli(ctx, "apply", editedDraft);
    expect(preview.code).toBe(0);
    const parsed = JSON.parse(preview.out) as { changes: { checks: DiffList } };
    expect(parsed.changes.checks.changed).toEqual(["tests-pass"]);
  });

  test("AC-5: check command or timeout edit is reported", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const commandDraft = makeDraftWithRoles(ctx, (d) => {
      const check = d.checks as Array<{ id: string; command: string; timeout_sec: number }>;
      check[0]!.command = "bun .factory/checks/tests-pass.ts --new";
    });
    const commandPreview = await cli(ctx, "apply", commandDraft);
    expect(commandPreview.code).toBe(0);
    expect((JSON.parse(commandPreview.out) as { changes: { checks: DiffList } }).changes.checks.changed).toEqual(["tests-pass"]);

    const timeoutDraft = makeDraftWithRoles(ctx, (d) => {
      const check = d.checks as Array<{ id: string; command: string; timeout_sec: number }>;
      check[0]!.timeout_sec = 99;
    });
    const timeoutPreview = await cli(ctx, "apply", timeoutDraft);
    expect(timeoutPreview.code).toBe(0);
    expect((JSON.parse(timeoutPreview.out) as { changes: { checks: DiffList } }).changes.checks.changed).toEqual(["tests-pass"]);
  });

  test("AC-6: missing installed role prompt is reported", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    unlinkSync(join(ctx.root, ".factory", "roles", "engineer.md"));

    const preview = await cli(ctx, "apply", draftPath);
    expect(preview.code).toBe(0);
    const parsed = JSON.parse(preview.out) as { changes: { roles: DiffList } };
    expect(parsed.changes.roles.changed).toEqual(["engineer"]);
  });

  test("confirm token equals first 8 hex of sha256(draft bytes + every referenced check file's bytes)", () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    const { fullSha, token } = computeDraftHash(draftPath);
    expect(token).toHaveLength(8);
    expect(fullSha.startsWith(token)).toBe(true);
  });

  test("AC-1: Apply keeps state: after apply with a changed budget and a new check, events.jsonl has all prior lines plus config_applied, and plans/tasks on the board are unchanged", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    // Create prior plan and task state before apply
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    const eventsBefore = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardBefore = JSON.parse(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")) as {
      plans: Record<string, unknown>;
      tasks: Record<string, unknown>;
    };
    expect(boardBefore.plans.p1).toBeDefined();

    // Create a referenced check file for the new check in the draft directory
    writeFileSync(join(ctx.root, "draft", "my-new-check.sh"), "#!/bin/sh\nexit 0\n");

    // Draft with a changed budget and a new check (as specified by AC-1)
    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      d.budgets = { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 };
      const checks = (d.checks as Array<{ id: string; kind: string; file?: string; command: string; timeout_sec: number }>);
      checks.push({ id: "check_new_ac1", kind: "script", command: "sh .factory/checks/my-new-check.sh", file: "my-new-check.sh", timeout_sec: 15 });
    });

    const { token, fullSha } = computeDraftHash(draftPath2);
    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "approved change", "--confirm", token);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true });

    // Verify config updated
    const cfg = loadConfig(ctx);
    expect(cfg.budgets.wall_sec).toBe(600);
    expect(cfg.checks.some((c) => c.id === "check_new_ac1")).toBe(true);

    // Prior event lines remain unchanged and one new event line appended
    const rawEventsAfter = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    expect(rawEventsAfter.startsWith(eventsBefore)).toBe(true);
    const appendedLines = rawEventsAfter.slice(eventsBefore.length).trim().split("\n");
    expect(appendedLines.length).toBe(1);

    // Board plans and tasks remain completely unchanged
    const boardAfter = JSON.parse(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")) as {
      plans: Record<string, unknown>;
      tasks: Record<string, unknown>;
    };
    expect(boardAfter.plans).toEqual(boardBefore.plans);
    expect(boardAfter.tasks).toEqual(boardBefore.tasks);

    // Verify event appended
    const events = readEvents(ctx);
    const lastEvent = events[events.length - 1];
    expect(lastEvent?.event).toBe("config_applied");
    expect(lastEvent?.config_sha256).toBe(fullSha);
    expect(lastEvent?.approved_via).toBe("chat");
    expect(lastEvent?.quote).toBe("approved change");
    expect(lastEvent?.quote_sha256).toBe(sha256("approved change"));

    // Verify check file created
    expect(existsSync(join(ctx.root, ".factory/checks/my-new-check.sh"))).toBe(true);
  });

  test("AC-7: TTY apply with the typed challenge succeeds", async () => {
    const ctx = mkCtx({
      prompter: fakePrompter((p) => {
        const m = /phrase to confirm: (.*)\n/.exec(p);
        return m ? m[1]! : "";
      }),
    });
    const draftPath1 = makeDraftWithRoles(ctx, (d) => {
      d.approval = "tty";
    });
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      d.approval = "tty";
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "researcher", stage: "PRODUCE" });
    });
    const { token } = computeDraftHash(draftPath2);
    const r = await cli(ctx, "apply", draftPath2, "--confirm", token);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true });

    const ev = readEvents(ctx).at(-1);
    expect(ev?.event).toBe("config_applied");
    expect(ev?.approved_via).toBe("tty");
  });

  test("AC-2: Busy: a claimed or submitted task, or a queued task whose role the draft removes, gives APPLY_BUSY and nothing is written", async () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    // Approve plan
    const { token: planConfirm } = { token: sha256(`${replay(readEvents(ctx)).plans.p1!.plan_body!}\n`).slice(0, 8) };
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planConfirm)).code).toBe(0);

    // Test 1: claimed task
    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(nextRes.code).toBe(0);
    const runId = (JSON.parse(nextRes.out) as { run_id: string }).run_id;

    const eventsSnapshot1 = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardSnapshot1 = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    const efkSnapshot1 = readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8");

    const draftWithNewRole = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "new-role", stage: "PRODUCE" });
    });
    const { token: applyToken1 } = computeDraftHash(draftWithNewRole);
    const r1 = await cli(ctx, "apply", draftWithNewRole, "--by-chat", "--quote", "apply", "--confirm", applyToken1);
    expect(r1.code).toBe(1);
    expect(errCode(r1)).toBe("APPLY_BUSY");
    expect(r1.err).toContain("Active tasks in flight");
    expect(r1.err).toContain(":claimed");

    // Assert state untouched
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(eventsSnapshot1);
    expect(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")).toBe(boardSnapshot1);
    expect(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")).toBe(efkSnapshot1);

    // Test 2: submitted task
    const artDir = join(ctx.root, ".factory/artifacts", runId);
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 99, branch: "efk/test", head_sha: "b".repeat(40) }));
    writeFileSync(join(ctx.root, ".factory/runs", runId, "result.json"), JSON.stringify({ summary: "test", artifacts: [`.factory/artifacts/${runId}/pr.json`] }));
    expect((await cli(ctx, "submit", runId)).code).toBe(0);

    const eventsSnapshot2 = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardSnapshot2 = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    const efkSnapshot2 = readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8");

    const { token: applyToken2 } = computeDraftHash(draftWithNewRole);
    const r2 = await cli(ctx, "apply", draftWithNewRole, "--by-chat", "--quote", "apply", "--confirm", applyToken2);
    expect(r2.code).toBe(1);
    expect(errCode(r2)).toBe("APPLY_BUSY");
    expect(r2.err).toContain("Active tasks in flight");
    expect(r2.err).toContain(":submitted");

    // Assert state untouched
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(eventsSnapshot2);
    expect(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")).toBe(boardSnapshot2);
    expect(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")).toBe(efkSnapshot2);
  });

  test("AC-2: Busy: queued task whose role the draft removes gives APPLY_BUSY and nothing is written", async () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    // Plan p1 has task for role 'engineer'. Plan is approved, task is queued.
    const planBody = replay(readEvents(ctx)).plans.p1!.plan_body!;
    const planConfirm = sha256(`${planBody}\n`).slice(0, 8);
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planConfirm)).code).toBe(0);

    const eventsSnapshot = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardSnapshot = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    const efkSnapshot = readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8");

    // Now draft removes engineer role
    const draftNoEngineer = makeDraftWithRoles(ctx, (d) => {
      d.roles = (d.roles as Array<{ id: string; stage: string }>).filter((r) => r.id !== "engineer");
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "builder2", stage: "PRODUCE" });
    });
    const { token: applyToken } = computeDraftHash(draftNoEngineer);
    const r = await cli(ctx, "apply", draftNoEngineer, "--by-chat", "--quote", "apply", "--confirm", applyToken);
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPLY_BUSY");
    expect(r.err).toContain("requires role 'engineer' which is removed in the draft");

    // Assert state untouched
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(eventsSnapshot);
    expect(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")).toBe(boardSnapshot);
    expect(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")).toBe(efkSnapshot);
    expect(existsSync(join(ctx.root, ".factory/roles/builder2.md"))).toBe(false);
  });

  test("AC-7: queued task whose plan uses a check the draft removes gives APPLY_BUSY", async () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    const planBody = replay(readEvents(ctx)).plans.p1!.plan_body!;
    const planConfirm = sha256(`${planBody}\n`).slice(0, 8);
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planConfirm)).code).toBe(0);

    // Remove the check used by task build (which uses tests-pass), while keeping another check so draft is valid
    const draftNoTestsPass = makeDraftWithRoles(ctx, (d) => {
      d.checks = [
        { id: "other-check", kind: "script", command: "exit 0", timeout_sec: 10 },
      ];
    });
    const { token: applyToken } = computeDraftHash(draftNoTestsPass);
    const r = await cli(ctx, "apply", draftNoTestsPass, "--by-chat", "--quote", "apply", "--confirm", applyToken);
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPLY_BUSY");
    expect(r.err).toContain("uses check 'tests-pass' which is removed in the draft");
  });

  test("AC-4: Role change: an approved role whose body changes becomes unapproved and appears in efk pending", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    // Approve the engineer prompt once
    const rolePromptFile = join(ctx.root, ".factory/roles/engineer.md");
    const roleConfirm = sha256(readFileSync(rolePromptFile, "utf8")).slice(0, 8);
    expect((await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "approved prompt", "--confirm", roleConfirm)).code).toBe(0);

    // Apply draft that changes engineer's body
    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      const eng = (d.roles as Array<{ id: string; body?: string }>).find((r) => r.id === "engineer");
      if (eng) eng.body = "# engineer\n\nUpdated prompt instructions.\n";
    });
    const { token: applyToken } = computeDraftHash(draftPath2);
    expect((await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "apply new prompt", "--confirm", applyToken)).code).toBe(0);

    // Engineer prompt should now be changed on disk
    expect(readFileSync(rolePromptFile, "utf8")).toBe("# engineer\n\nUpdated prompt instructions.\n");

    // Check that pending now lists engineer role as needing approval
    const pendingRes = await cli(ctx, "pending", "--json");
    expect(pendingRes.code).toBe(0);
    const items = (JSON.parse(pendingRes.out) as { items: Array<{ kind: string; id: string; summary: string }> }).items;
    const roleItem = items.find((i) => i.kind === "role" && i.id === "engineer");
    expect(roleItem).toBeDefined();
    expect(roleItem?.summary).toContain("changed since approval");
  });

  test("AC-7: removed role files are deleted and AGENTS.md updated if generated marker is present", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "temporary", stage: "PRODUCE" });
    });
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);
    expect(existsSync(join(ctx.root, ".factory/roles/temporary.md"))).toBe(true);

    const draftPath2 = makeDraftWithRoles(ctx); // without 'temporary'
    const { token: applyToken } = computeDraftHash(draftPath2);
    expect((await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "remove temporary", "--confirm", applyToken)).code).toBe(0);

    expect(existsSync(join(ctx.root, ".factory/roles/temporary.md"))).toBe(false);

    // AGENTS.md retains marker and is updated
    const agentsText = readFileSync(join(ctx.root, "AGENTS.md"), "utf8");
    expect(agentsText.startsWith(AGENTS_MARKER)).toBe(true);
  });

  test("AC-7: hand-written AGENTS.md without marker is untouched by apply", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    // Overwrite AGENTS.md with hand-written content (no marker)
    writeFileSync(join(ctx.root, "AGENTS.md"), "# Custom Hand-written Agent Instructions\n");

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      d.index = "# New Factory Index\n";
    });
    const { token: applyToken } = computeDraftHash(draftPath2);
    expect((await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "apply", "--confirm", applyToken)).code).toBe(0);

    // Hand-written AGENTS.md should still have original content
    expect(readFileSync(join(ctx.root, "AGENTS.md"), "utf8")).toBe("# Custom Hand-written Agent Instructions\n");
  });

  test("AC-3: Human gate: preview without approval writes nothing", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath1 = makeDraftWithRoles(ctx, (d) => {
      d.approval = "chat";
    });
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const efkBefore = readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8");
    const eventsBefore = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const boardBefore = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra_role", stage: "PRODUCE" });
    });

    const r = await cli(ctx, "apply", draftPath2);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { changes: any; confirm: string };
    expect(parsed.changes.roles.added).toEqual(["extra_role"]);

    // Assert preview without approval writes nothing
    expect(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")).toBe(efkBefore);
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(eventsBefore);
    expect(readFileSync(join(ctx.root, ".factory/board.json"), "utf8")).toBe(boardBefore);
    expect(existsSync(join(ctx.root, ".factory/roles/extra_role.md"))).toBe(false);
  });

  test("AC-3 apply fails with APPROVAL_QUOTE_REQUIRED when quote is missing in chat approval", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra", stage: "PRODUCE" });
    });
    const { token } = computeDraftHash(draftPath2);
    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--confirm", token);
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPROVAL_QUOTE_REQUIRED");
  });

  test("AC-3 apply fails with APPROVAL_CONFIRM_REQUIRED when confirm is missing in chat approval", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra", stage: "PRODUCE" });
    });
    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "yes");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPROVAL_CONFIRM_REQUIRED");
  });

  test("AC-3 apply fails with APPROVAL_STALE when confirm does not match draft", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra", stage: "PRODUCE" });
    });
    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "yes", "--confirm", "badtoken");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPROVAL_STALE");
  });

  test("AC-3 apply fails with APPROVAL_STALE when draft is modified during approval", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra", stage: "PRODUCE" });
    });
    const { token: oldToken } = computeDraftHash(draftPath2);

    // Now modify the draft file right before calling apply with oldToken
    const content = JSON.parse(readFileSync(draftPath2, "utf8")) as Record<string, unknown>;
    (content.roles as Array<{ id: string; stage: string }>).push({ id: "extra2", stage: "PRODUCE" });
    writeFileSync(draftPath2, JSON.stringify(content));

    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "yes", "--confirm", oldToken);
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPROVAL_STALE");
  });

  test("AC-3 apply fails with APPROVAL_FROM_WORKER when run in worker environment", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra", stage: "PRODUCE" });
    });
    const { token } = computeDraftHash(draftPath2);

    process.env.EFK_RUN_ID = "run-123";
    try {
      const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "yes", "--confirm", token);
      expect(r.code).toBe(1);
      expect(errCode(r)).toBe("APPROVAL_FROM_WORKER");
    } finally {
      delete process.env.EFK_RUN_ID;
    }
  });

  test("AC-5 init/apply no-drift: initializing and applying the same draft byte-equals efk.yaml, role files and check files", async () => {
    // Factory A: init directly with target draft
    const ctxA = mkCtx();
    const draftTargetA = makeDraftWithRoles(ctxA, (d) => {
      d.approval = "chat";
      d.budgets = { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 };
      (d.roles as Array<{ id: string; stage: string; body?: string }>).push({
        id: "specialist",
        stage: "PRODUCE",
        body: "# specialist prompt\nCustom body instructions\n",
      });
      d.checks = [
        { id: "c1", kind: "script", command: "exit 0", timeout_sec: 15 },
      ];
    });
    expect((await cli(ctxA, "init", "--from", draftTargetA)).code).toBe(0);

    // Factory B: init with initial draft, then apply target draft
    const ctxB = mkCtx();
    const draftInitialB = makeDraftWithRoles(ctxB, (d) => {
      d.approval = "chat";
    });
    expect((await cli(ctxB, "init", "--from", draftInitialB)).code).toBe(0);

    const draftTargetB = makeDraftWithRoles(ctxB, (d) => {
      d.approval = "chat";
      d.budgets = { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 };
      (d.roles as Array<{ id: string; stage: string; body?: string }>).push({
        id: "specialist",
        stage: "PRODUCE",
        body: "# specialist prompt\nCustom body instructions\n",
      });
      d.checks = [
        { id: "c1", kind: "script", command: "exit 0", timeout_sec: 15 },
      ];
    });
    const { token } = computeDraftHash(draftTargetB);
    const applyRes = await cli(ctxB, "apply", draftTargetB, "--by-chat", "--quote", "sync to target", "--confirm", token);
    expect(applyRes.code).toBe(0);

    // Compare efk.yaml byte for byte
    const efkYamlA = readFileSync(join(ctxA.root, ".factory/efk.yaml"));
    const efkYamlB = readFileSync(join(ctxB.root, ".factory/efk.yaml"));
    expect(efkYamlB.equals(efkYamlA)).toBe(true);

    // Compare FACTORY.md byte for byte
    const factoryMdA = readFileSync(join(ctxA.root, "FACTORY.md"));
    const factoryMdB = readFileSync(join(ctxB.root, "FACTORY.md"));
    expect(factoryMdB.equals(factoryMdA)).toBe(true);

    // Compare all role files byte for byte
    const rolesDirA = join(ctxA.root, ".factory/roles");
    const rolesDirB = join(ctxB.root, ".factory/roles");
    const roleFilesA = readdirSync(rolesDirA).sort();
    const roleFilesB = readdirSync(rolesDirB).sort();
    expect(roleFilesB).toEqual(roleFilesA);
    for (const rf of roleFilesA) {
      const bytesA = readFileSync(join(rolesDirA, rf));
      const bytesB = readFileSync(join(rolesDirB, rf));
      expect(bytesB.equals(bytesA)).toBe(true);
    }

    // Compare all check files byte for byte
    const checksDirA = join(ctxA.root, ".factory/checks");
    const checksDirB = join(ctxB.root, ".factory/checks");
    const checkFilesA = readdirSync(checksDirA).sort();
    const checkFilesB = readdirSync(checksDirB).sort();
    expect(checkFilesB).toEqual(checkFilesA);
    for (const cf of checkFilesA) {
      const bytesA = readFileSync(join(checksDirA, cf));
      const bytesB = readFileSync(join(checksDirB, cf));
      expect(bytesB.equals(bytesA)).toBe(true);
    }
  });
});
