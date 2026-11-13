import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { lessonId } from "../src/lessons";
import { mutate } from "../src/state";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";

function lessonsDraft(ctx: ReturnType<typeof mkCtx>, approval: "chat" | "tty" = "chat"): string {
  return draft(ctx, (d) => {
    d.approval = approval;
    d.roles = [
      { id: "planner", stage: "PLAN" },
      { id: "writer", stage: "PRODUCE" },
      { id: "editor", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ];
  });
}

function writeLessonFile(ctx: ReturnType<typeof mkCtx>, role: string, rule: string, sources: string[] = ["Source: test"]): { id: string; path: string } {
  const id = lessonId(role, rule);
  const dir = join(ctx.root, ".factory", "lessons", role);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  writeFileSync(path, `${rule}\n\n${sources.join("\n")}\n`);
  return { id, path };
}

async function pendingLesson(ctx: ReturnType<typeof mkCtx>, role: string, id: string) {
  const p = JSON.parse((await cli(ctx, "pending", "--json")).out) as {
    items: Array<{ kind: string; id: string; summary: string; confirm: string; command: string; reject_command?: string }>;
  };
  return p.items.find((i) => i.kind === "lesson" && i.id === `${role}/${id}`);
}

async function planOneTask(ctx: ReturnType<typeof mkCtx>, role = "writer", planId = "p1", taskId = "t1") {
  const planPath = join(ctx.root, `${planId}.yaml`);
  writeFileSync(planPath, [
    `id: ${planId}`,
    "tier: AUTO",
    "tasks:",
    `  - id: ${taskId}`,
    `    role: ${role}`,
    "    description: write it",
    "    checks: [tests-pass]",
    "    rubric:",
    "      - { id: AC-1, criterion: done }",
  ].join("\n"));
  expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
  const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string; confirm: string }> };
  const item = pending.items.find((i) => i.kind === "plan" && i.id === planId);
  if (!item) throw new Error("missing pending plan");
  expect((await cli(ctx, "approve", planId, "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
}

beforeEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

afterEach(() => {
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

describe("lessons", () => {
  test("AC-1: propose derives from release rejections and skips plan_rejected", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx));

    mutate(ctx, (tx) => {
      tx.emit({ event: "task_queued", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", status: "queued", lineage_id: "p.t" });
      tx.emit({ event: "plan_rejected", plan_id: "p", reason: "plan feedback" });
      tx.emit({ event: "release_rejected", task_id: "p.t", run_id: "p.t-a1", reason: "cite the source URL" });
      return null;
    });

    const res = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string; path: string }> };
    expect(res.proposed.length).toBe(1);
    expect(res.proposed[0]?.role).toBe("writer");

    const body = readFileSync(join(ctx.root, res.proposed[0]!.path), "utf8");
    expect(body.split("\n")[0]).toBe("cite the source URL");
    expect(body).toContain("Source: release rejected p.t-a1 (p.t)");
  });

  test("AC-2: propose derives check/error clusters per role and skips criterion clusters", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx));

    const writeRun = (runId: string, checkId: string, criterionId: string) => {
      const dir = join(ctx.root, ".factory", "runs", runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "verdict.json"), JSON.stringify({ l1: [{ id: checkId, code: 1 }], l2: [{ id: criterionId, score: 0 }] }));
      writeFileSync(join(dir, `${checkId}.log`), "(fail) expected links\n");
    };

    writeRun("p.t-a1", "links", "AC-3");
    writeRun("p.t-a2", "links", "AC-3");

    mutate(ctx, (tx) => {
      tx.emit({ event: "task_queued", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", status: "queued", lineage_id: "p.t" });
      tx.emit({ event: "claimed", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", run_id: "p.t-a1", attempt: 1, status: "claimed", contract_sha256: "a".repeat(64) });
      tx.emit({ event: "verified_fail", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", run_id: "p.t-a1", attempt: 1, status: "verified_fail", error_code: "RESULT_INVALID" });
      tx.emit({ event: "claimed", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", run_id: "p.t-a2", attempt: 2, status: "claimed", contract_sha256: "b".repeat(64) });
      tx.emit({ event: "verified_fail", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", run_id: "p.t-a2", attempt: 2, status: "verified_fail", error_code: "RESULT_INVALID" });
      tx.emit({ event: "task_queued", task_id: "p.e", plan_id: "p", role: "editor", tier: "AUTO", status: "queued", lineage_id: "p.e" });
      tx.emit({ event: "claimed", task_id: "p.e", plan_id: "p", role: "editor", tier: "AUTO", run_id: "p.e-a1", attempt: 1, status: "claimed", contract_sha256: "c".repeat(64) });
      tx.emit({ event: "verified_fail", task_id: "p.e", plan_id: "p", role: "editor", tier: "AUTO", run_id: "p.e-a1", attempt: 1, status: "verified_fail", error_code: "RESULT_INVALID" });
      return null;
    });

    const res = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; path: string }> };
    const writerLessons = res.proposed.filter((x) => x.role === "writer");
    const editorLessons = res.proposed.filter((x) => x.role === "editor");
    expect(writerLessons.length).toBeGreaterThan(0);
    expect(editorLessons.length).toBe(0);

    const text = readFileSync(join(ctx.root, writerLessons[0]!.path), "utf8");
    expect(text).toContain("Before submitting, make sure check links passes");
    expect(text).not.toContain("criterion:AC-3");
  });

  test("AC-3: propose is idempotent", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx));
    mutate(ctx, (tx) => {
      tx.emit({ event: "task_queued", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", status: "queued", lineage_id: "p.t" });
      tx.emit({ event: "release_rejected", task_id: "p.t", run_id: "p.t-a1", reason: "cite source" });
      return null;
    });

    const first = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ id: string }> };
    const second = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ id: string }> };
    expect(first.proposed.length).toBe(1);
    expect(second.proposed).toEqual([]);
  });

  test("AC-4: approve/revert are human-only", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "tty"));
    const { id } = writeLessonFile(ctx, "writer", "Always cite source URLs");

    process.env.EFK_ACTOR = "agent:x";
    expect(errCode(await cli(ctx, "lessons", "approve", `writer/${id}`))).toBe("APPROVAL_REFUSED");

    const chatCtx = mkCtx();
    await cli(chatCtx, "init", "--from", lessonsDraft(chatCtx, "chat"));
    const chatLesson = writeLessonFile(chatCtx, "writer", "Always cite source URLs");
    process.env.EFK_RUN_ID = "run-1";
    expect(errCode(await cli(chatCtx, "lessons", "approve", `writer/${chatLesson.id}`, "--by-chat", "--quote", "yes", "--confirm", "deadbeef"))).toBe("APPROVAL_FROM_WORKER");

    expect(readEvents(ctx).every((e) => e.event !== "lesson_approved" && e.event !== "lesson_reverted")).toBe(true);
    expect(readEvents(chatCtx).every((e) => e.event !== "lesson_approved" && e.event !== "lesson_reverted")).toBe(true);
  });

  test("AC-5: chat approval binds token", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    const { id } = writeLessonFile(ctx, "writer", "Always cite source URLs");
    const item = await pendingLesson(ctx, "writer", id);
    if (!item) throw new Error("missing pending lesson");

    expect((await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
    const ev = readEvents(ctx).find((e) => e.event === "lesson_approved");
    expect(ev?.quote).toBe("yes");

    expect(errCode(await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", "deadbeef"))).toBe("APPROVAL_STALE");
    expect(errCode(await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--confirm", item.confirm))).toBe("APPROVAL_QUOTE_REQUIRED");
  });

  test("AC-6: pending lists unapproved lessons and reappears after edit", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    const { id, path } = writeLessonFile(ctx, "writer", "Always cite source URLs", ["Source: one", "Source: two"]);
    const item = await pendingLesson(ctx, "writer", id);
    if (!item) throw new Error("missing lesson pending");
    expect(item.command).toContain("--by-chat --quote");
    expect(item.reject_command).toContain("--by-chat --quote");
    const commandToken = /--confirm\s+([0-9a-f]{8})/.exec(item.command)?.[1];
    const rejectToken = /--confirm\s+([0-9a-f]{8})/.exec(item.reject_command ?? "")?.[1];
    expect(commandToken).toBe(rejectToken);

    expect((await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm)).code).toBe(0);
    expect(await pendingLesson(ctx, "writer", id)).toBeUndefined();

    const current = readFileSync(path, "utf8");
    writeFileSync(path, current.replace("Always cite source URLs", "Always cite canonical source URLs"));
    expect(await pendingLesson(ctx, "writer", id)).toBeDefined();
  });

  test("AC-7: capsule injects approved lessons", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "writer", "p1", "t1");

    const { id } = writeLessonFile(ctx, "writer", "Always cite source URLs");
    const item = await pendingLesson(ctx, "writer", id);
    if (!item) throw new Error("missing lesson");
    await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm);

    const n = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { run_id: string; capsule: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect(cap).toContain("## Lessons (writer)");
    expect(cap.indexOf("## Lessons (writer)")).toBeLessThan(cap.indexOf("## Role: writer"));
  });

  test("AC-8: no lessons leaves capsule unchanged (no lessons section)", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "writer", "p1", "t1");
    const n = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect(cap).not.toContain("## Lessons (writer)");
  });

  test("AC-9: changed or reverted lessons are excluded and list --history shows approval/revert", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "writer", "p1", "t1");

    const { id, path } = writeLessonFile(ctx, "writer", "Always cite source URLs");
    const item = await pendingLesson(ctx, "writer", id);
    if (!item) throw new Error("missing lesson");
    await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm);

    writeFileSync(path, readFileSync(path, "utf8").replace("Always", "Always and always"));
    await cli(ctx, "lessons", "revert", `writer/${id}`, "--reason", "bad rule", "--by-chat", "--quote", "no", "--confirm", (await pendingLesson(ctx, "writer", id))!.confirm);

    const list = JSON.parse((await cli(ctx, "lessons", "list", "--history", "--json")).out) as {
      lessons: Array<{ id: string; state: string; history?: Array<{ event: string; actor: string; approved_via: string | null; quote: string | null; sha8: string; reason?: string }> }>;
    };
    const hit = list.lessons.find((l) => l.id === id);
    expect(hit?.state).toBe("reverted");
    expect(hit?.history?.some((h) => h.event === "lesson_approved" && h.actor.includes(":"))).toBe(true);
    expect(hit?.history?.some((h) => h.event === "lesson_reverted" && h.reason === "bad rule")).toBe(true);

    const n = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect(cap).not.toContain(id);
  });

  test("AC-10: role isolation", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "editor", "p1", "t1");

    const { id } = writeLessonFile(ctx, "writer", "Always cite source URLs");
    const item = await pendingLesson(ctx, "writer", id);
    if (!item) throw new Error("missing lesson");
    await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm);

    const n = JSON.parse((await cli(ctx, "next", "--role", "editor", "--json")).out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect(cap).not.toContain("## Lessons (editor)");
    expect(cap).not.toContain(id);
  });

  test("AC-11: cap 20 lessons", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "writer", "p1", "t1");

    for (let i = 0; i < 21; i++) {
      const { id } = writeLessonFile(ctx, "writer", `Rule ${String(i).padStart(2, "0")}`);
      const item = await pendingLesson(ctx, "writer", id);
      if (!item) throw new Error("missing lesson");
      await cli(ctx, "lessons", "approve", `writer/${id}`, "--by-chat", "--quote", "yes", "--confirm", item.confirm);
    }

    const n = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { capsule: string; run_id: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect((cap.match(/\(L-[0-9a-f]{8} v1\)/g) ?? []).length).toBe(20);
    expect(cap).toContain("(1 more approved lessons not shown; run efk lessons list)");
  });

  test("AC-12: contract snapshot covers injected lessons but ignores other approvals", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    await planOneTask(ctx, "writer", "p1", "t1");

    const first = writeLessonFile(ctx, "writer", "Always cite source URLs");
    const firstPending = await pendingLesson(ctx, "writer", first.id);
    if (!firstPending) throw new Error("missing lesson");
    await cli(ctx, "lessons", "approve", `writer/${first.id}`, "--by-chat", "--quote", "yes", "--confirm", firstPending.confirm);

    const n = JSON.parse((await cli(ctx, "next", "--role", "writer", "--json")).out) as { run_id: string };
    const run = n.run_id;
    const artDir = join(ctx.root, ".factory", "artifacts", run);
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "out.txt"), "ok\n");
    writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify({ summary: "ok", artifacts: [`.factory/artifacts/${run}/out.txt`] }));

    const second = writeLessonFile(ctx, "writer", "Use canonical URL format");
    const secondPending = await pendingLesson(ctx, "writer", second.id);
    if (!secondPending) throw new Error("missing second lesson");
    await cli(ctx, "lessons", "approve", `writer/${second.id}`, "--by-chat", "--quote", "yes", "--confirm", secondPending.confirm);

    expect((await cli(ctx, "submit", run)).code).toBe(0);

    const ctx2 = mkCtx();
    await cli(ctx2, "init", "--from", lessonsDraft(ctx2, "chat"));
    await planOneTask(ctx2, "writer", "p2", "t1");
    const only = writeLessonFile(ctx2, "writer", "Keep one source of truth");
    const onlyPending = await pendingLesson(ctx2, "writer", only.id);
    if (!onlyPending) throw new Error("missing lesson in ctx2");
    await cli(ctx2, "lessons", "approve", `writer/${only.id}`, "--by-chat", "--quote", "yes", "--confirm", onlyPending.confirm);

    const n2 = JSON.parse((await cli(ctx2, "next", "--role", "writer", "--json")).out) as { run_id: string };
    const run2 = n2.run_id;
    mkdirSync(join(ctx2.root, ".factory", "artifacts", run2), { recursive: true });
    writeFileSync(join(ctx2.root, ".factory", "artifacts", run2, "out.txt"), "ok\n");
    writeFileSync(join(ctx2.root, ".factory", "runs", run2, "result.json"), JSON.stringify({ summary: "ok", artifacts: [`.factory/artifacts/${run2}/out.txt`] }));

    writeFileSync(only.path, readFileSync(only.path, "utf8") + "Source: changed\n");
    expect(errCode(await cli(ctx2, "submit", run2))).toBe("TAMPER_DETECTED");
  });

  test("AC-13: replay compatibility omits empty lessons key", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    const board = JSON.parse(readFileSync(join(ctx.root, ".factory", "board.json"), "utf8")) as Record<string, unknown>;
    expect("lessons" in board).toBe(false);

    const resumed = JSON.parse((await cli(ctx, "resume", "--json")).out) as Record<string, unknown>;
    expect(resumed).toEqual(board);

    const replayed = replay(readEvents(ctx));
    expect("lessons" in replayed).toBe(false);
  });

  test("AC-14: domain-agnostic lesson text in capsules", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--example", "content-marketing")).code).toBe(0);
    const cfg = Bun.YAML.parse(readFileSync(join(ctx.root, ".factory", "efk.yaml"), "utf8")) as { roles: Array<{ id: string; stage: string }> };
    const producer = cfg.roles.find((r) => r.stage === "PRODUCE")?.id;
    if (!producer) throw new Error("missing producer role");
    const { id } = writeLessonFile(ctx, producer, "Always include the source URL");

    const pending = await pendingLesson(ctx, producer, id);
    if (!pending) throw new Error("missing pending lesson");
    process.env.EFK_ACTOR = "human:tester";
    await cli(ctx, "lessons", "approve", `${producer}/${id}`, "--confirm", pending.confirm);

    const planPath = join(ctx.root, "plan-content.yaml");
    writeFileSync(planPath, [
      "id: p1",
      "tier: AUTO",
      "tasks:",
      "  - id: t1",
      `    role: ${producer}`,
      "    description: draft content",
      "    checks: [post-rules]",
      "    rubric:",
      "      - { id: AC-1, criterion: includes source URL }",
    ].join("\n"));
    await cli(ctx, "plan", "add", planPath);
    const planPending = JSON.parse((await cli(ctx, "pending", "--json")).out).items.find((i: { kind: string; id: string }) => i.kind === "plan" && i.id === "p1");
    await cli(ctx, "approve", "p1", "--confirm", planPending.confirm);
    delete process.env.EFK_ACTOR;

    const n = JSON.parse((await cli(ctx, "next", "--role", producer, "--json")).out) as { capsule: string };
    const cap = readFileSync(join(ctx.root, n.capsule), "utf8");
    expect(cap).toContain("## Lessons");
    expect(cap).not.toContain("PR");
  });

  test("AC-15: gates command set remains available", async () => {
    const pkg = JSON.parse(readFileSync(join(ctxRoot(), "package.json"), "utf8")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.lint).toBeDefined();
    expect(pkg.scripts?.typecheck).toBeDefined();
    expect(pkg.scripts?.test).toBeDefined();
  });

  test("AC-16: pending reject_command can revert never-approved lessons", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    mutate(ctx, (tx) => {
      tx.emit({ event: "task_queued", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", status: "queued", lineage_id: "p.t" });
      tx.emit({ event: "release_rejected", task_id: "p.t", run_id: "p.t-a1", reason: "cite source" });
      return null;
    });
    await cli(ctx, "lessons", "propose", "--json");

    const all = JSON.parse((await cli(ctx, "pending", "--json")).out) as {
      items: Array<{ kind: string; id: string; confirm: string; reject_command?: string }>;
    };
    const item = all.items.find((i) => i.kind === "lesson");
    if (!item) throw new Error("missing pending lesson");
    await cli(ctx, "lessons", "revert", item.id, "--reason", "not useful", "--by-chat", "--quote", "no", "--confirm", item.confirm);

    const board = replay(readEvents(ctx));
    const [role, id] = item.id.split("/");
    expect(board.lessons?.[role!]?.[id!]).toEqual({ approved_sha256: null, approved_body: null, version: 0, reverted: true });
    expect(await pendingLesson(ctx, role!, id!)).toBeUndefined();

    const proposedAgain = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ id: string }> };
    expect(proposedAgain.proposed).toEqual([]);
  });

  test("AC-17: rule-line edit keeps identity/version and propose stays deduped", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", lessonsDraft(ctx, "chat"));
    mutate(ctx, (tx) => {
      tx.emit({ event: "task_queued", task_id: "p.t", plan_id: "p", role: "writer", tier: "AUTO", status: "queued", lineage_id: "p.t" });
      tx.emit({ event: "release_rejected", task_id: "p.t", run_id: "p.t-a1", reason: "cite source" });
      return null;
    });

    const first = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ role: string; id: string; path: string }> };
    const l = first.proposed[0]!;
    const pending1 = await pendingLesson(ctx, l.role, l.id);
    if (!pending1) throw new Error("missing pending");
    await cli(ctx, "lessons", "approve", `${l.role}/${l.id}`, "--by-chat", "--quote", "yes", "--confirm", pending1.confirm);

    const p = join(ctx.root, l.path);
    writeFileSync(p, readFileSync(p, "utf8").replace("cite source", "cite authoritative source"));
    const pending2 = await pendingLesson(ctx, l.role, l.id);
    if (!pending2) throw new Error("missing pending after edit");
    await cli(ctx, "lessons", "approve", `${l.role}/${l.id}`, "--by-chat", "--quote", "yes", "--confirm", pending2.confirm);

    const board = replay(readEvents(ctx));
    expect(board.lessons?.[l.role]?.[l.id]?.version).toBe(2);

    const second = JSON.parse((await cli(ctx, "lessons", "propose", "--json")).out) as { proposed: Array<{ id: string }> };
    expect(second.proposed).toEqual([]);
  });
});

function ctxRoot(): string {
  return join(import.meta.dir, "..");
}
