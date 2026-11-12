import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, confirmFor, draft, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { renderAgentsMd } from "../src/render";
import { sha256 } from "../src/hash";
import type { Ctx } from "../src/ctx";

type Item = { kind: string; id: string; summary: string; confirm: string; command: string };

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

const ROLES = [
  { id: "tech-lead", stage: "PLAN" },
  { id: "engineer", stage: "PRODUCE" },
  { id: "reviewer", stage: "VERIFY" },
  { id: "releaser", stage: "RELEASE" },
];

/** A factory (chat or tty) with plan p1 added but not approved. Engineer tasks are tier HUMAN. */
async function factory(approval: "chat" | "tty"): Promise<Ctx> {
  const ctx = mkCtx(approval === "chat" ? { prompter: fakePrompter(() => "", false) } : {});
  const r = await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.approval = approval;
    d.roles = ROLES;
    d.tiers = { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] };
  }));
  expect(r.code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  return ctx;
}

const pendingItems = async (ctx: Ctx): Promise<Item[]> => {
  const r = await cli(ctx, "pending", "--json");
  expect(r.code).toBe(0);
  return (JSON.parse(r.out) as { items: Item[] }).items;
};
const eventsText = (ctx: Ctx) => readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
const boardText = (ctx: Ctx) => readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
const approvalEvents = (ctx: Ctx) => readEvents(ctx).filter((e) => e.event === "plan_approved" || e.event === "released" || e.event === "role_prompt_approved");

async function approvePlanByChat(ctx: Ctx): Promise<void> {
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "plan", "p1"))).code).toBe(0);
}

/** Drives p1.build through claim, submit and a passing verify; returns the run id waiting on a HUMAN release. */
async function verifiedRun(ctx: Ctx): Promise<string> {
  const { run_id } = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const dir = join(ctx.root, ".factory/artifacts", run_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: 3, failed: 0 }));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
  writeFileSync(join(ctx.root, ".factory/runs", run_id, "result.json"), JSON.stringify({
    summary: "done",
    artifacts: [`.factory/artifacts/${run_id}/test-report.json`, `.factory/artifacts/${run_id}/patch.diff`, `.factory/artifacts/${run_id}/pr.json`],
  }));
  expect((await cli(ctx, "submit", run_id)).code).toBe(0);
  const verdict = join(ctx.root, "verdict.json");
  writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "test/a.test.ts" }] }));
  expect((await cli(ctx, "verify", run_id, "--verdict", verdict)).code).toBe(0);
  return run_id;
}

/** Gates the engineer prompt (approve once in a terminal), then edits it so it waits on a human again. */
async function editedRole(ctx: Ctx): Promise<void> {
  const tty = { ...ctx, prompter: fakePrompter((p) => /phrase to confirm: (.*)\n/.exec(p)?.[1] ?? "") };
  expect((await cli(tty, "roles", "approve", "engineer")).code).toBe(0);
  const p = join(ctx.root, ".factory/roles/engineer.md");
  writeFileSync(p, `${readFileSync(p, "utf8")}\nnew line\n`);
}

describe("efk pending (self-39)", () => {
  test("AC-1: lists unapproved plans, HUMAN releases and gated role prompts with kind/id/summary/confirm/command", async () => {
    const ctx = await factory("chat");
    let items = await pendingItems(ctx);
    expect(items).toHaveLength(1);
    const plan = items[0]!;
    expect(plan.kind).toBe("plan");
    expect(plan.id).toBe("p1");
    expect(plan.summary).toContain("tasks: build");
    expect(plan.summary).toContain("1 rubric criteria");
    expect(plan.confirm).toMatch(/^[0-9a-f]{8}$/);
    expect(plan.confirm).toBe(sha256(`${replay(readEvents(ctx)).plans.p1!.plan_body!}\n`).slice(0, 8));
    expect(plan.command).toBe(`efk approve p1 --by-chat --quote "<human's exact words>" --confirm ${plan.confirm}`);

    await approvePlanByChat(ctx);
    const run = await verifiedRun(ctx);
    await editedRole(ctx);
    items = await pendingItems(ctx);
    expect(items.map((i) => `${i.kind}:${i.id}`)).toEqual([`release:${run}`, "role:engineer"]);
    const rel = items[0]!;
    expect(rel.summary).toContain("tier HUMAN");
    expect(rel.summary).toContain("PR #7 efk/x");
    expect(rel.summary).toContain("verdict pass (1/1 criteria)");
    expect(rel.command).toContain(`efk release ${run} --by-chat`);
    expect(rel.command).toContain(`--confirm ${rel.confirm}`);
    const role = items[1]!;
    expect(role.summary).toContain("changed since approval");
    expect(role.confirm).toBe(sha256(readFileSync(join(ctx.root, ".factory/roles/engineer.md"), "utf8")).slice(0, 8));
    expect(role.command).toBe(`efk roles approve engineer --by-chat --quote "<human's exact words>" --confirm ${role.confirm}`);

    const text = await cli(ctx, "pending");
    expect(text.out).toContain(`[release] ${run} (confirm ${rel.confirm})`);
  });

  test("AC-1: tty factories get commands without --by-chat; empty queue says so", async () => {
    const ctx = await factory("tty");
    const items = await pendingItems(ctx);
    expect(items[0]!.command).toBe(`efk approve p1 --confirm ${items[0]!.confirm}`);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
    expect(await pendingItems(ctx)).toEqual([]);
    expect((await cli(ctx, "pending")).out).toBe("Nothing is waiting on a human.\n");
  });

  test("AC-2: pending is read-only (board.json and events.jsonl byte-identical)", async () => {
    const ctx = await factory("chat");
    await approvePlanByChat(ctx);
    await verifiedRun(ctx);
    await editedRole(ctx);
    const ev = eventsText(ctx);
    const bd = boardText(ctx);
    await cli(ctx, "pending", "--json");
    await cli(ctx, "pending");
    expect(eventsText(ctx)).toBe(ev);
    expect(boardText(ctx)).toBe(bd);
  });
});

describe("--confirm binds approvals to what the human saw (self-39)", () => {
  test("AC-3: chat approve/release/roles approve without --confirm fail APPROVAL_CONFIRM_REQUIRED and write nothing", async () => {
    const ctx = await factory("chat");
    let before = eventsText(ctx);
    expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(eventsText(ctx)).toBe(before);

    await approvePlanByChat(ctx);
    const run = await verifiedRun(ctx);
    await editedRole(ctx);
    before = eventsText(ctx);
    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CONFIRM_REQUIRED");
    expect(eventsText(ctx)).toBe(before);
  });

  test("AC-4: plan revised after the token was shown -> APPROVAL_STALE, no plan_approved", async () => {
    const ctx = await factory("chat");
    const token = await confirmFor(ctx, "plan", "p1");
    await cli(ctx, "plan", "add", writePlan(ctx, "plan.yaml", (s) => s.replace("Implement the change", "Implement a different change")));
    const n = approvalEvents(ctx).length;
    expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", token))).toBe("APPROVAL_STALE");
    expect(approvalEvents(ctx)).toHaveLength(n);
    expect(replay(readEvents(ctx)).plans.p1!.approved_sha256).toBeNull();
  });

  test("AC-4: stale token on tty approve is refused before the challenge", async () => {
    const ctx = await factory("tty");
    let asked = false;
    const tty = { ...ctx, prompter: fakePrompter(() => ((asked = true), "")) };
    expect(errCode(await cli(tty, "approve", "p1", "--confirm", "deadbeef"))).toBe("APPROVAL_STALE");
    expect(asked).toBe(false);
    expect(approvalEvents(ctx)).toHaveLength(0);
  });

  test("AC-4: verdict or head changed after the token -> APPROVAL_STALE on release, task stays verified_pass", async () => {
    const ctx = await factory("chat");
    await approvePlanByChat(ctx);
    const run = await verifiedRun(ctx);
    const token = await confirmFor(ctx, "release", run);
    const pr = join(ctx.root, ".factory/artifacts", run, "pr.json");
    writeFileSync(pr, JSON.stringify({ number: 7, branch: "efk/x", head_sha: "b".repeat(40) }));
    const n = approvalEvents(ctx).length;
    expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", token))).toBe("APPROVAL_STALE");
    expect(approvalEvents(ctx)).toHaveLength(n);
    expect(replay(readEvents(ctx)).tasks["p1.build"]!.status).toBe("verified_pass");
    expect((await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "release", run))).code).toBe(0);
    expect(replay(readEvents(ctx)).tasks["p1.build"]!.status).toBe("released");
  });

  test("AC-4: role prompt edited after the token -> APPROVAL_STALE, no role_prompt_approved", async () => {
    const ctx = await factory("chat");
    await editedRole(ctx);
    const token = await confirmFor(ctx, "role", "engineer");
    const p = join(ctx.root, ".factory/roles/engineer.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}another edit\n`);
    const n = approvalEvents(ctx).length;
    expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes", "--confirm", token))).toBe("APPROVAL_STALE");
    expect(approvalEvents(ctx)).toHaveLength(n);
  });
});

describe("roles approve --by-chat (self-39)", () => {
  test("AC-5: succeeds under approval: chat and records approved_via chat with the quote hash", async () => {
    const ctx = await factory("chat");
    await editedRole(ctx);
    process.env.EFK_ACTOR = "agent:pi";
    const r = await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes, approve the engineer prompt", "--confirm", await confirmFor(ctx, "role", "engineer"));
    expect(r.code).toBe(0);
    const ev = readEvents(ctx).filter((e) => e.event === "role_prompt_approved").at(-1)!;
    expect(ev.approved_via).toBe("chat");
    expect(ev.quote_sha256).toBe(sha256("yes, approve the engineer prompt"));
    expect(ev.challenge_sha256).toBeNull();
    expect((await pendingItems(ctx)).filter((i) => i.kind === "role")).toEqual([]);
  });

  test("AC-5: refused under approval: tty", async () => {
    const ctx = await factory("tty");
    await editedRole(ctx);
    const before = eventsText(ctx);
    expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes", "--confirm", await confirmFor(ctx, "role", "engineer")))).toBe("APPROVAL_CHAT_DISABLED");
    expect(eventsText(ctx)).toBe(before);
  });

  test("AC-5: the tty path still refuses agent actors", async () => {
    const ctx = await factory("chat");
    process.env.EFK_ACTOR = "agent:pi";
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("APPROVAL_REFUSED");
  });
});

describe("worker envs cannot approve by chat (self-39)", () => {
  for (const v of ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const) {
    test(`AC-6: ${v} set -> approve, release and roles approve refused with APPROVAL_FROM_WORKER`, async () => {
      const ctx = await factory("chat");
      const planToken = await confirmFor(ctx, "plan", "p1");
      process.env[v] = "from-worker";
      expect(errCode(await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", planToken))).toBe("APPROVAL_FROM_WORKER");
      delete process.env[v];

      await approvePlanByChat(ctx);
      const run = await verifiedRun(ctx);
      await editedRole(ctx);
      const relToken = await confirmFor(ctx, "release", run);
      const roleToken = await confirmFor(ctx, "role", "engineer");
      const before = eventsText(ctx);
      process.env[v] = "from-worker";
      expect(errCode(await cli(ctx, "release", run, "--by-chat", "--quote", "yes", "--confirm", relToken))).toBe("APPROVAL_FROM_WORKER");
      expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat", "--quote", "yes", "--confirm", roleToken))).toBe("APPROVAL_FROM_WORKER");
      expect(eventsText(ctx)).toBe(before);
    });
  }
});

describe("AGENTS.md human proxy section (self-39)", () => {
  const TTY_AGENTS = `<!-- generated by efk from FACTORY.md; edit FACTORY.md and run \`efk render\` -->
# Agent instructions

This repo runs an efk factory. Read \`FACTORY.md\` (below), then work only through the \`efk\` CLI:

- \`efk next --role <role> --json\` claims a task and returns the capsule path. Read only that capsule.
- Write artifacts and \`result.json\` where the capsule says, then \`efk submit <run_id>\`.
- Never edit \`.factory/\` files by hand, except the editable config in \`.factory/config/\`. Plan approval and HUMAN releases are typed by a human in a terminal.

---

# F
`;

  test("AC-7: tty output is unchanged and has no Human proxy section", () => {
    expect(renderAgentsMd("# F\n")).toBe(TTY_AGENTS);
    expect(renderAgentsMd("# F\n", "tty")).toBe(TTY_AGENTS);
  });

  test("AC-7: chat output has the Human proxy section with the relay rules", () => {
    const md = renderAgentsMd("# F\n", "chat");
    expect(md).toContain("## Human proxy (approval: chat)");
    expect(md).toContain("efk pending --json");
    expect(md).toContain("copied exactly. Never paraphrase or invent a quote.");
    expect(md).toContain("--confirm <token>");
    expect(md).toContain("APPROVAL_STALE");
    expect(md.endsWith("---\n\n# F\n")).toBe(true);
  });

  test("AC-7: chat plan-review-required wording appears only when required=true", () => {
    const required = renderAgentsMd("# F\n", "chat", true);
    const optional = renderAgentsMd("# F\n", "chat", false);
    expect(required).toContain("Plans appear only after independent review passes");
    expect(required).toContain("summary` (including review notes)");
    expect(optional).not.toContain("independent review passes");
    expect(optional).not.toContain("including review notes");
  });

  test("AC-7: init and render pick the section from the factory's approval mode", async () => {
    const chat = await factory("chat");
    const tty = await factory("tty");
    expect(readFileSync(join(chat.root, "AGENTS.md"), "utf8")).toContain("## Human proxy");
    expect(readFileSync(join(tty.root, "AGENTS.md"), "utf8")).not.toContain("Human proxy");
    expect((await cli(chat, "render")).code).toBe(0);
    expect(readFileSync(join(chat.root, "AGENTS.md"), "utf8")).toContain("## Human proxy");
  });
});
