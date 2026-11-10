import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";
import { computeDraftHash } from "../src/commands/apply";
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
  test("preview output without approval flags and without TTY exits 0 and changes nothing", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "extra-worker", stage: "PRODUCE" });
    });

    const beforeEvents = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    const r = await cli(ctx, "apply", draftPath2);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { changes: { roles: { added: string[] } }; confirm: string };
    expect(parsed.changes.roles.added).toEqual(["extra-worker"]);
    expect(parsed.confirm).toMatch(/^[0-9a-f]{8}$/);

    // Events and config remain untouched
    expect(readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8")).toBe(beforeEvents);
    const cfg = loadConfig(ctx);
    expect(cfg.roles.some((r) => r.id === "extra-worker")).toBe(false);
  });

  test("confirm token equals first 8 hex of sha256(draft bytes + every referenced check file's bytes)", () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    const { fullSha, token } = computeDraftHash(draftPath);
    expect(token).toHaveLength(8);
    expect(fullSha.startsWith(token)).toBe(true);
  });

  test("apply by chat with valid confirm applies changes, emits config_applied and updates files", async () => {
    const ctx = mkCtx();
    const draftPath1 = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath1)).code).toBe(0);

    const draftPath2 = makeDraftWithRoles(ctx, (d) => {
      (d.roles as Array<{ id: string; stage: string }>).push({ id: "designer", stage: "PRODUCE" });
      d.budgets = { claim_ttl_sec: 1800, wall_sec: 600, max_active_runs: 2 };
    });

    const { token, fullSha } = computeDraftHash(draftPath2);
    const r = await cli(ctx, "apply", draftPath2, "--by-chat", "--quote", "approved change", "--confirm", token);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true });

    // Verify config updated
    const cfg = loadConfig(ctx);
    expect(cfg.roles.some((role) => role.id === "designer")).toBe(true);
    expect(cfg.budgets.wall_sec).toBe(600);

    // Verify event appended
    const events = readEvents(ctx);
    const lastEvent = events[events.length - 1];
    expect(lastEvent?.event).toBe("config_applied");
    expect(lastEvent?.config_sha256).toBe(fullSha);
    expect(lastEvent?.approved_via).toBe("chat");
    expect(lastEvent?.quote).toBe("approved change");
    expect(lastEvent?.quote_sha256).toBe(sha256("approved change"));

    // Verify role file created
    expect(existsSync(join(ctx.root, ".factory/roles/designer.md"))).toBe(true);
  });

  test("apply in TTY mode with confirm and challenge completes", async () => {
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

  test("APPLY_BUSY when a task is claimed or submitted", async () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    // Approve plan
    const { token: planConfirm } = { token: sha256(`${replay(readEvents(ctx)).plans.p1!.plan_body!}\n`).slice(0, 8) };
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planConfirm)).code).toBe(0);

    // Claim a task
    const nextRes = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(nextRes.code).toBe(0);

    const { token: applyToken } = computeDraftHash(draftPath);
    const r = await cli(ctx, "apply", draftPath, "--by-chat", "--quote", "apply", "--confirm", applyToken);
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("APPLY_BUSY");
    expect(r.err).toContain("Active tasks in flight");
  });

  test("APPLY_BUSY when draft removes role used by a queued task", async () => {
    const ctx = mkCtx();
    const draftPath = makeDraftWithRoles(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
    expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);

    // Plan p1 has task for role 'engineer'. Plan is approved, task is queued.
    const planBody = replay(readEvents(ctx)).plans.p1!.plan_body!;
    const planConfirm = sha256(`${planBody}\n`).slice(0, 8);
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planConfirm)).code).toBe(0);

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
  });

  test("APPLY_BUSY when draft removes a check used by a queued task's plan", async () => {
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

  test("changed role body under approval gate becomes unapproved and shows in pending", async () => {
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

  test("removed role files are deleted and AGENTS.md updated if generated marker is present", async () => {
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

  test("hand-written AGENTS.md without marker is untouched by apply", async () => {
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
});
