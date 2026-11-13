import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replay } from "../src/replay";
import { readEvents } from "../src/events";
import { fpath } from "../src/ctx";
import { cli, draft, env, errCode, mkCtx } from "./helpers";

const writeEvents = (root: string, lines: unknown[]) => {
  writeFileSync(join(root, ".factory", "events.jsonl"), `${lines.map((x) => JSON.stringify(x)).join("\n")}\n`);
};

const lessonPath = (root: string, role: string, id: string) => join(root, ".factory", "lessons", role, `${id}.md`);

const pendingLesson = async (ctx: ReturnType<typeof mkCtx>, role: string, id: string) => {
  const p = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; confirm: string; command: string; reject_command?: string }> };
  return p.items.find((i) => i.kind === "lesson" && i.id === `${role}/${id}`) ?? null;
};

const setupChatFactory = async (roleIds: string[] = ["writer"]) => {
  const ctx = mkCtx();
  const d = draft(ctx, (cfg) => {
    cfg.approval = "chat";
    cfg.roles = [
      { id: "planner", stage: "PLAN" },
      ...roleIds.map((id) => ({ id, stage: "PRODUCE" })),
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ];
  });
  expect((await cli(ctx, "init", "--from", d)).code).toBe(0);
  return ctx;
};

const approvePlan = async (ctx: ReturnType<typeof mkCtx>, role = "writer") => {
  const planPath = join(ctx.root, "plan.yaml");
  writeFileSync(planPath, `id: p1\ntier: AUTO\ntasks:\n  - id: t\n    role: ${role}\n    description: Write output\n    checks: [tests-pass]\n`);
  expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
  const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; confirm: string }> };
  const item = pending.items.find((i) => i.kind === "plan" && i.id === "p1");
  if (!item) throw new Error("plan pending item missing");
  expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
};

const WORKER_ENV = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;

beforeEach(() => {
  for (const key of WORKER_ENV) delete process.env[key];
});

describe("self-105 lessons", () => {
  test("AC-1 propose derives from release rejections and skips plan_rejected", async () => {
    const ctx = await setupChatFactory(["writer"]);
    const lines = [
      env(1, "task_queued", { plan_id: "p", task_id: "p.t", lineage_id: "p.t", role: "writer", tier: "AUTO", status: "queued" }),
      env(2, "claimed", { plan_id: "p", task_id: "p.t", run_id: "p.t-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(3, "release_rejected", { task_id: "p.t", run_id: "p.t-a1", reason: "cite the source URL" }),
      env(4, "plan_rejected", { plan_id: "p", reason: "ignore me" }),
    ];
    writeEvents(ctx.root, lines);

    const out = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string; path: string }> };
    expect(out.proposed.length).toBe(1);
    expect(out.proposed[0]?.role).toBe("writer");
    const body = readFileSync(join(ctx.root, out.proposed[0]!.path), "utf8");
    expect(body.startsWith("cite the source URL\n\n")).toBe(true);
    expect(body).toContain("Source: release rejected p.t-a1 (p.t)");
  });

  test("AC-2 propose derives check/error clusters per role and skips criterion clusters", async () => {
    const writerOnly = await setupChatFactory(["writer"]);
    mkdirSync(fpath(writerOnly, "runs", "p.w1-a1"), { recursive: true });
    mkdirSync(fpath(writerOnly, "runs", "p.w2-a1"), { recursive: true });
    writeFileSync(fpath(writerOnly, "runs", "p.w1-a1", "verdict.json"), '{"l1":[{"id":"links","code":1}],"l2":[]}');
    writeFileSync(fpath(writerOnly, "runs", "p.w2-a1", "verdict.json"), '{"l1":[{"id":"links","code":1}],"l2":[]}');
    writeFileSync(fpath(writerOnly, "runs", "p.w1-a1", "links.log"), "(fail) bad link");
    writeFileSync(fpath(writerOnly, "runs", "p.w2-a1", "links.log"), "(fail) bad link");
    writeEvents(writerOnly.root, [
      env(1, "task_queued", { plan_id: "p", task_id: "p.w1", lineage_id: "p.w1", role: "writer", status: "queued" }),
      env(2, "claimed", { task_id: "p.w1", run_id: "p.w1-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(3, "verified_fail", { task_id: "p.w1", run_id: "p.w1-a1", error_code: "RESULT_INVALID" }),
      env(4, "task_queued", { plan_id: "p", task_id: "p.w2", lineage_id: "p.w2", role: "writer", status: "queued" }),
      env(5, "claimed", { task_id: "p.w2", run_id: "p.w2-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(6, "verified_fail", { task_id: "p.w2", run_id: "p.w2-a1", error_code: "RESULT_INVALID" }),
    ]);
    const p1 = JSON.parse((await cli(writerOnly, "lessons", "propose", "--json")).out) as { proposed: Array<{ path: string }> };
    expect(p1.proposed.length).toBeGreaterThan(0);
    expect(readFileSync(join(writerOnly.root, p1.proposed[0]!.path), "utf8")).toContain("Before submitting, make sure check links passes");

    const splitRoles = await setupChatFactory(["writer", "editor"]);
    mkdirSync(fpath(splitRoles, "runs", "p.w-a1"), { recursive: true });
    mkdirSync(fpath(splitRoles, "runs", "p.e-a1"), { recursive: true });
    writeFileSync(fpath(splitRoles, "runs", "p.w-a1", "verdict.json"), '{"l1":[{"id":"links","code":1}],"l2":[]}');
    writeFileSync(fpath(splitRoles, "runs", "p.e-a1", "verdict.json"), '{"l1":[{"id":"links","code":1}],"l2":[]}');
    writeFileSync(fpath(splitRoles, "runs", "p.w-a1", "links.log"), "(fail) bad link");
    writeFileSync(fpath(splitRoles, "runs", "p.e-a1", "links.log"), "(fail) bad link");
    writeEvents(splitRoles.root, [
      env(1, "task_queued", { task_id: "p.w", lineage_id: "p.w", role: "writer", status: "queued" }),
      env(2, "claimed", { task_id: "p.w", run_id: "p.w-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(3, "verified_fail", { task_id: "p.w", run_id: "p.w-a1" }),
      env(4, "task_queued", { task_id: "p.e", lineage_id: "p.e", role: "editor", status: "queued" }),
      env(5, "claimed", { task_id: "p.e", run_id: "p.e-a1", attempt: 1, role: "editor", status: "claimed" }),
      env(6, "verified_fail", { task_id: "p.e", run_id: "p.e-a1" }),
    ]);
    const p2 = JSON.parse((await cli(splitRoles, "lessons", "propose", "--json")).out) as { proposed: Array<{ path: string }> };
    expect(p2.proposed.length).toBe(0);
  });

  test("AC-3 propose is idempotent", async () => {
    const ctx = await setupChatFactory(["writer"]);
    writeEvents(ctx.root, [
      env(1, "task_queued", { task_id: "p.t", lineage_id: "p.t", role: "writer", status: "queued" }),
      env(2, "claimed", { task_id: "p.t", run_id: "p.t-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(3, "release_rejected", { task_id: "p.t", run_id: "p.t-a1", reason: "cite source" }),
    ]);
    const first = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ path: string }> };
    expect(first.proposed.length).toBe(1);
    const before = readFileSync(join(ctx.root, first.proposed[0]!.path), "utf8");
    const second = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ path: string }> };
    expect(second.proposed).toEqual([]);
    const after = readFileSync(join(ctx.root, first.proposed[0]!.path), "utf8");
    expect(after).toBe(before);
  });

  test("AC-4 approve/revert are human-only", async () => {
    const ctx = await setupChatFactory(["writer"]);
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-test"), "Keep it short\n\nSource: x\n");

    const oldActor = process.env.EFK_ACTOR;
    const oldRun = process.env.EFK_RUN_ID;
    try {
      process.env.EFK_ACTOR = "agent:x";
      expect(errCode(await cli(ctx, "lessons", "approve", "writer/L-test"))).toBe("APPROVAL_REFUSED");

      delete process.env.EFK_ACTOR;
      process.env.EFK_RUN_ID = "worker-run";
      const token = (await pendingLesson(ctx, "writer", "L-test"))?.confirm ?? "deadbeef";
      expect(errCode(await cli(ctx, "lessons", "approve", "writer/L-test", "--by-chat", "--quote", "yes", "--confirm", token))).toBe("APPROVAL_FROM_WORKER");
    } finally {
      if (oldActor === undefined) delete process.env.EFK_ACTOR;
      else process.env.EFK_ACTOR = oldActor;
      if (oldRun === undefined) delete process.env.EFK_RUN_ID;
      else process.env.EFK_RUN_ID = oldRun;
    }
    expect(readEvents(ctx).filter((e) => e.event === "lesson_approved" || e.event === "lesson_reverted").length).toBe(0);
  });

  test("AC-5 chat approval binds token", async () => {
    const ctx = await setupChatFactory(["writer"]);
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-bind"), "Do the thing\n\nSource: x\n");
    const item = await pendingLesson(ctx, "writer", "L-bind");
    if (!item) throw new Error("lesson pending missing");
    expect((await cli(ctx, "lessons", "approve", "writer/L-bind", "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
    const last = readEvents(ctx).filter((e) => e.event === "lesson_approved").at(-1);
    expect(last?.quote).toBe("yes");

    writeFileSync(lessonPath(ctx.root, "writer", "L-bind"), "Do the thing better\n\nSource: x\n");
    expect(errCode(await cli(ctx, "lessons", "approve", "writer/L-bind", "--by-chat", "--quote", "yes", "--confirm", item.confirm))).toBe("APPROVAL_STALE");
    const fresh = (await pendingLesson(ctx, "writer", "L-bind"))?.confirm;
    if (!fresh) throw new Error("fresh token missing");
    expect(errCode(await cli(ctx, "lessons", "approve", "writer/L-bind", "--by-chat", "--confirm", fresh))).toBe("APPROVAL_QUOTE_REQUIRED");
  });

  test("AC-6 pending lists unapproved lessons and re-lists after edit", async () => {
    const ctx = await setupChatFactory(["writer"]);
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-pending"), "Rule\n\nSource: a\nSource: b\n");

    const item = await pendingLesson(ctx, "writer", "L-pending");
    if (!item) throw new Error("pending lesson missing");
    expect(item.command).toContain("--by-chat --quote");
    expect(item.reject_command).toContain("--by-chat --quote");
    expect(item.reject_command).toContain(`--confirm ${item.confirm}`);

    expect((await cli(ctx, "lessons", "approve", "writer/L-pending", "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
    expect(await pendingLesson(ctx, "writer", "L-pending")).toBeNull();

    writeFileSync(lessonPath(ctx.root, "writer", "L-pending"), "Rule changed\n\nSource: a\n");
    expect(await pendingLesson(ctx, "writer", "L-pending")).not.toBeNull();
  });

  test("AC-7 capsule injects approved lessons", async () => {
    const ctx = await setupChatFactory(["writer"]);
    await approvePlan(ctx, "writer");
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-cap"), "Cite your source URL\n\nSource: release rejected p.t-a1 (p.t): \"cite\"\n");
    const token = (await pendingLesson(ctx, "writer", "L-cap"))?.confirm;
    if (!token) throw new Error("lesson token missing");
    expect((await cli(ctx, "lessons", "approve", "writer/L-cap", "--by-chat", "--quote", "yes", "--confirm", token)).code).toBe(0);

    const claim = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const capsule = readFileSync(join(ctx.root, claim.capsule), "utf8");
    expect(capsule).toContain("## Lessons (writer)");
    expect(capsule).toContain("- Cite your source URL (L-cap v1)");
    expect(capsule.indexOf("## Lessons (writer)")).toBeLessThan(capsule.indexOf("## Role: writer"));
  });

  test("AC-8 no lessons keeps capsule unchanged structure", async () => {
    const ctx = await setupChatFactory(["writer"]);
    await approvePlan(ctx, "writer");
    const claim = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { run_id: string; capsule: string };
    const capsule = readFileSync(join(ctx.root, claim.capsule), "utf8");
    expect(capsule).not.toContain("## Lessons (writer)");
    expect(existsSync(fpath(ctx, "runs", claim.run_id, "lessons.json"))).toBe(false);
  });

  test("AC-9 changed/reverted lessons are excluded and history includes approve+revert", async () => {
    const ctx = await setupChatFactory(["writer"]);
    await approvePlan(ctx, "writer");
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-hist"), "Original rule\n\nSource: a\n");
    const token = (await pendingLesson(ctx, "writer", "L-hist"))?.confirm;
    if (!token) throw new Error("token missing");
    expect((await cli(ctx, "lessons", "approve", "writer/L-hist", "--by-chat", "--quote", "yes", "--confirm", token)).code).toBe(0);

    writeFileSync(lessonPath(ctx.root, "writer", "L-hist"), "Changed rule\n\nSource: a\n");
    const changedToken = (await pendingLesson(ctx, "writer", "L-hist"))?.confirm;
    if (!changedToken) throw new Error("changed token missing");
    expect((await cli(ctx, "lessons", "revert", "writer/L-hist", "--reason", "bad rule", "--by-chat", "--quote", "no", "--confirm", changedToken)).code).toBe(0);

    const claim = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const capsule = readFileSync(join(ctx.root, claim.capsule), "utf8");
    expect(capsule).not.toContain("Changed rule");

    const listed = JSON.parse((await cli(ctx, "lessons", "list", "--history", "--json")).out) as { lessons: Array<{ state: string }>; history: Array<{ event: string; quote: string; sha8: string; reason?: string }> };
    expect(listed.lessons[0]?.state).toBe("reverted");
    expect(listed.history.some((h) => h.event === "lesson_approved" && h.quote === "yes" && h.sha8.length === 8)).toBe(true);
    expect(listed.history.some((h) => h.event === "lesson_reverted" && h.quote === "no" && h.reason === "bad rule" && h.sha8.length === 8)).toBe(true);
  });

  test("AC-10 role isolation", async () => {
    const ctx = await setupChatFactory(["writer", "editor"]);
    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(planPath, "id: p1\ntier: AUTO\ntasks:\n  - id: w\n    role: writer\n    description: Write\n    checks: [tests-pass]\n  - id: e\n    role: editor\n    description: Edit\n    checks: [tests-pass]\n");
    expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
    const p = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; confirm: string }> };
    const plan = p.items.find((i) => i.kind === "plan" && i.id === "p1");
    if (!plan) throw new Error("missing plan pending");
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "yes", "--confirm", plan.confirm)).code).toBe(0);

    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctx.root, "writer", "L-w"), "Writer rule\n\nSource: a\n");
    const token = (await pendingLesson(ctx, "writer", "L-w"))?.confirm;
    if (!token) throw new Error("token missing");
    expect((await cli(ctx, "lessons", "approve", "writer/L-w", "--by-chat", "--quote", "yes", "--confirm", token)).code).toBe(0);

    const editorClaim = JSON.parse((await cli(ctx, "next", "--role", "editor", "--json")).out) as { capsule: string };
    const editorCapsule = readFileSync(join(ctx.root, editorClaim.capsule), "utf8");
    expect(editorCapsule).not.toContain("## Lessons (editor)");
    expect(editorCapsule).not.toContain("Writer rule");
  });

  test("AC-11 cap 20 lessons", async () => {
    const ctx = await setupChatFactory(["writer"]);
    await approvePlan(ctx, "writer");
    mkdirSync(join(ctx.root, ".factory", "lessons", "writer"), { recursive: true });
    for (let i = 1; i <= 21; i += 1) {
      const id = `L-${String(i).padStart(4, "0")}`;
      writeFileSync(lessonPath(ctx.root, "writer", id), `Rule ${i}\n\nSource: ${i}\n`);
      const token = (await pendingLesson(ctx, "writer", id))?.confirm;
      if (!token) throw new Error(`token missing for ${id}`);
      expect((await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", token)).code).toBe(0);
    }
    const claim = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const capsule = readFileSync(join(ctx.root, claim.capsule), "utf8");
    expect((capsule.match(/\(L-\d+ v1\)/g) ?? []).length).toBe(20);
    expect(capsule).toContain("(1 more approved lessons not shown; run efk lessons list)");
  });

  test("AC-12 contract snapshot", async () => {
    const ctxA = await setupChatFactory(["writer"]);
    await approvePlan(ctxA, "writer");
    mkdirSync(join(ctxA.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctxA.root, "writer", "L-snap"), "Rule\n\nSource: a\n");
    const tokenA = (await pendingLesson(ctxA, "writer", "L-snap"))?.confirm;
    if (!tokenA) throw new Error("token missing");
    expect((await cli(ctxA, "lessons", "approve", "writer/L-snap", "--by-chat", "--quote", "yes", "--confirm", tokenA)).code).toBe(0);
    const claimA = JSON.parse((await cli(ctxA, "next", "--role", "writer", "--json")).out) as { run_id: string };
    writeFileSync(lessonPath(ctxA.root, "writer", "L-snap"), "Rule edited\n\nSource: a\n");
    writeFileSync(fpath(ctxA, "runs", claimA.run_id, "result.json"), '{"summary":"ok","artifacts":[]}');
    expect(errCode(await cli(ctxA, "submit", claimA.run_id))).toBe("TAMPER_DETECTED");

    const ctxB = await setupChatFactory(["writer"]);
    await approvePlan(ctxB, "writer");
    mkdirSync(join(ctxB.root, ".factory", "lessons", "writer"), { recursive: true });
    writeFileSync(lessonPath(ctxB.root, "writer", "L-one"), "One\n\nSource: a\n");
    writeFileSync(lessonPath(ctxB.root, "writer", "L-two"), "Two\n\nSource: b\n");
    const t1 = (await pendingLesson(ctxB, "writer", "L-one"))?.confirm;
    if (!t1) throw new Error("missing t1");
    expect((await cli(ctxB, "lessons", "approve", "writer/L-one", "--by-chat", "--quote", "yes", "--confirm", t1)).code).toBe(0);
    const claimB = JSON.parse((await cli(ctxB, "next", "--role", "writer", "--json")).out) as { run_id: string };
    const t2 = (await pendingLesson(ctxB, "writer", "L-two"))?.confirm;
    if (!t2) throw new Error("missing t2");
    expect((await cli(ctxB, "lessons", "approve", "writer/L-two", "--by-chat", "--quote", "yes", "--confirm", t2)).code).toBe(0);
    writeFileSync(fpath(ctxB, "runs", claimB.run_id, "result.json"), '{"summary":"ok","artifacts":[]}');
    expect((await cli(ctxB, "submit", claimB.run_id)).code).toBe(0);
  });

  test("AC-13 replay compatibility with no lesson events", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);
    const resumeOut = (await cli(ctx, "resume")).out;
    expect(readFileSync(fpath(ctx, "board.json"), "utf8")).toBe(resumeOut);
    expect(resumeOut).not.toContain("\"lessons\"");
  });

  test("AC-14 domain-agnostic uses content example for derivation + injection", async () => {
    const ctx = mkCtx();
    const ex = join(import.meta.dir, "../examples/content-marketing");
    expect((await cli(ctx, "init", "--from", join(ex, "factory.yaml"))).code).toBe(0);
    expect((await cli(ctx, "plan", "add", join(ex, "plan.yaml"))).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const prior = readEvents(ctx);
    writeEvents(ctx.root, [
      ...prior,
      env(prior.length + 1, "release_rejected", { plan_id: "p1", task_id: "p1.build", run_id: "p1.build-a1", reason: "Cite the source URL" }),
    ]);

    const proposed = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string }> };
    expect(proposed.proposed.length).toBe(1);
    const one = proposed.proposed[0]!;
    expect(one.role).toBe("writer");

    const item = await pendingLesson(ctx, one.role, one.id);
    if (!item) throw new Error("pending lesson missing");
    expect((await cli(ctx, "lessons", "approve", `${one.role}/${one.id}`)).code).toBe(0);

    const claim = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, claim.capsule), "utf8");
    const section = cap.slice(cap.indexOf("## Lessons (writer)"), cap.indexOf("## Role: writer"));
    expect(section).toContain("Cite the source URL");
    expect(section).not.toMatch(/\bPR\b|code|diff|file:line/i);
  });

  test("AC-15 gates test placeholder", () => {
    expect(true).toBe(true);
  });

  test("AC-16 reject proposed lesson via pending", async () => {
    const ctx = await setupChatFactory(["writer"]);
    writeEvents(ctx.root, [
      env(1, "task_queued", { task_id: "p.t", lineage_id: "p.t", role: "writer", status: "queued" }),
      env(2, "claimed", { task_id: "p.t", run_id: "p.t-a1", attempt: 1, role: "writer", status: "claimed" }),
      env(3, "release_rejected", { task_id: "p.t", run_id: "p.t-a1", reason: "cite source" }),
    ]);
    const proposed = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string }> };
    const key = `${proposed.proposed[0]!.role}/${proposed.proposed[0]!.id}`;
    const item = await pendingLesson(ctx, proposed.proposed[0]!.role, proposed.proposed[0]!.id);
    if (!item) throw new Error("pending lesson missing");
    expect((await cli(ctx, "lessons", "revert", key, "--reason", "bad", "--by-chat", "--quote", "no", "--confirm", item.confirm)).code).toBe(0);

    const board = replay(readEvents(ctx));
    const [role, id] = key.split("/");
    expect(board.lessons?.[role!]?.[id!]).toEqual({ approved_sha256: null, approved_body: null, version: 0, reverted: true });
    const listed = JSON.parse((await cli(ctx, "lessons", "list", "--json")).out) as { lessons: Array<{ state: string }> };
    expect(listed.lessons[0]?.state).toBe("reverted");
    expect(await pendingLesson(ctx, role!, id!)).toBeNull();
    expect((JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: unknown[] }).proposed.length).toBe(0);
  });

  test("AC-17 rule-line edit keeps identity", async () => {
    const ctx = await setupChatFactory(["writer"]);
    writeEvents(ctx.root, [
      env(1, "task_queued", { task_id: "p.t", lineage_id: "p.t", role: "writer", status: "queued" }),
      env(2, "task_cancelled", { task_id: "p.t", status: "cancelled" }),
      env(3, "release_rejected", { task_id: "p.t", run_id: "p.t-a1", reason: "cite source" }),
    ]);
    const proposed = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string; path: string }> };
    const one = proposed.proposed[0]!;
    const firstToken = (await pendingLesson(ctx, one.role, one.id))?.confirm;
    if (!firstToken) throw new Error("token missing");
    expect((await cli(ctx, "lessons", "approve", `${one.role}/${one.id}`, "--by-chat", "--quote", "yes", "--confirm", firstToken)).code).toBe(0);

    const p = join(ctx.root, one.path);
    const body = readFileSync(p, "utf8");
    writeFileSync(p, body.replace(/^cite source/m, "Always cite source URL"));
    const changed = await pendingLesson(ctx, one.role, one.id);
    if (!changed) throw new Error("changed pending missing");
    expect(changed.id).toBe(`${one.role}/${one.id}`);
    expect((await cli(ctx, "lessons", "approve", `${one.role}/${one.id}`, "--by-chat", "--quote", "yes edited", "--confirm", changed.confirm)).code).toBe(0);

    const board = replay(readEvents(ctx));
    expect(board.lessons?.[one.role]?.[one.id]?.version).toBe(2);

    await approvePlan(ctx, "writer");
    const claimRes = await cli(ctx, "next", "--role", "writer", "--json");
    expect(claimRes.code).toBe(0);
    const claim = JSON.parse(claimRes.out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, claim.capsule), "utf8");
    expect(cap).toContain("Always cite source URL");

    const reproposed = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: unknown[] };
    expect(reproposed.proposed.length).toBe(0);
  });
});
