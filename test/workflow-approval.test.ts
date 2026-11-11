import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import { sha256 } from "../src/hash";
import { confirmToken } from "../src/challenge";
import { replay } from "../src/replay";

function draftWithWorkflow(ctx: ReturnType<typeof mkCtx>, approval: "tty" | "chat" = "tty"): string {
  return draft(ctx, (d) => {
    d.approval = approval;
    (d.budgets as Record<string, unknown>).max_active_runs = 5;
  });
}

function writeSampleWorkflow(ctx: ReturnType<typeof mkCtx>, title = "Deploy service", steps = "1. build\n2. test\n3. deploy") {
  const p = join(ctx.root, "workflows.md");
  writeFileSync(p, [
    `## ${title}`,
    "Trigger: manual",
    "Steps:",
    steps,
    "Checked by: reviewer",
    "Done when: prod live",
    "Ships to: prod",
    "Source: doc:Playbook",
  ].join("\n"));
  return p;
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

describe("workflow-approval (self-47)", () => {
  test("AC-1: Approve: efk workflows approve <id> (tty challenge and chat with quote+confirm) emits workflow_approved and the board shows approved_sha256 and version; shown by named tests", async () => {
    // 1. TTY approval
    let askPrompt = "";
    const ctxTty = mkCtx({
      prompter: {
        isInteractive: () => true,
        ask: async (p: string) => {
          askPrompt = p;
          const match = /Type this phrase to confirm: (.*)\n/.exec(p);
          return match?.[1] ?? "";
        },
      },
    });
    process.env.EFK_ACTOR = "human:tester";
    await cli(ctxTty, "init", "--from", draftWithWorkflow(ctxTty, "tty"));
    const wfPath = writeSampleWorkflow(ctxTty);
    expect((await cli(ctxTty, "import-workflows", wfPath)).code).toBe(0);

    const approveTty = await cli(ctxTty, "workflows", "approve", "deploy-service");
    expect(approveTty.code).toBe(0);
    expect(askPrompt).toContain("Approve workflow deploy-service?");

    let events = readEvents(ctxTty);
    let approvedEvent = events.find((e) => e.event === "workflow_approved");
    expect(approvedEvent).toBeDefined();
    expect(approvedEvent?.workflow_id).toBe("deploy-service");
    expect(approvedEvent?.approved_via).toBe("tty");
    expect(approvedEvent?.workflow_sha256).toBeDefined();

    let board = JSON.parse(readFileSync(join(ctxTty.root, ".factory/board.json"), "utf8")) as {
      workflows: Record<string, { approved_sha256: string; version: number; approved_body: string }>;
    };
    expect(board.workflows["deploy-service"]?.approved_sha256).toBe(approvedEvent?.workflow_sha256 ?? "");
    expect(board.workflows["deploy-service"]?.version).toBe(1);

    // 2. Chat approval with quote and confirm (version increments to 2)
    const ctxChat = mkCtx();
    await cli(ctxChat, "init", "--from", draftWithWorkflow(ctxChat, "chat"));
    const wfChatPath = writeSampleWorkflow(ctxChat);
    await cli(ctxChat, "import-workflows", wfChatPath);

    const wfContent = readFileSync(join(ctxChat.root, ".factory/workflows/deploy-service.md"), "utf8");
    const token = confirmToken(wfContent);

    const approveChat = await cli(ctxChat, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "looks great let's approve", "--confirm", token);
    expect(approveChat.code).toBe(0);

    events = readEvents(ctxChat);
    approvedEvent = events.find((e) => e.event === "workflow_approved");
    expect(approvedEvent).toBeDefined();
    expect(approvedEvent?.workflow_id).toBe("deploy-service");
    expect(approvedEvent?.approved_via).toBe("chat");
    expect(approvedEvent?.quote).toBe("looks great let's approve");
    expect(approvedEvent?.quote_sha256).toBe(sha256("looks great let's approve"));

    board = JSON.parse(readFileSync(join(ctxChat.root, ".factory/board.json"), "utf8"));
    expect(board.workflows["deploy-service"]?.approved_sha256).toBe(sha256(wfContent));
    expect(board.workflows["deploy-service"]?.version).toBe(1);

    // Edit and re-approve to test version increment
    writeFileSync(join(ctxChat.root, ".factory/workflows/deploy-service.md"), `${wfContent}\nInputs: payload\n`);
    const newContent = readFileSync(join(ctxChat.root, ".factory/workflows/deploy-service.md"), "utf8");
    const newToken = confirmToken(newContent);
    const approveChat2 = await cli(ctxChat, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve version 2", "--confirm", newToken);
    expect(approveChat2.code).toBe(0);

    board = JSON.parse(readFileSync(join(ctxChat.root, ".factory/board.json"), "utf8"));
    expect(board.workflows["deploy-service"]?.version).toBe(2);
    expect(board.workflows["deploy-service"]?.approved_sha256).toBe(sha256(newContent));
  });

  test("AC-2: Refusals: chat approval without --confirm, a stale confirm token, and approval from a worker env each fail with the existing approval error codes; shown by named tests", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draftWithWorkflow(ctx, "chat"));
    const wfPath = writeSampleWorkflow(ctx);
    await cli(ctx, "import-workflows", wfPath);

    const content = readFileSync(join(ctx.root, ".factory/workflows/deploy-service.md"), "utf8");
    const token = confirmToken(content);

    // 1. Without --confirm in chat mode -> APPROVAL_CONFIRM_REQUIRED
    const missingConfirm = await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve it");
    expect(errCode(missingConfirm)).toBe("APPROVAL_CONFIRM_REQUIRED");

    // 2. Stale confirm token -> APPROVAL_STALE
    const staleConfirm = await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve it", "--confirm", "deadbeef");
    expect(errCode(staleConfirm)).toBe("APPROVAL_STALE");

    // 3. From worker env (EFK_RUN_ID set) -> APPROVAL_FROM_WORKER (in chat) or APPROVAL_REFUSED (in tty)
    process.env.EFK_RUN_ID = "run-123";
    const workerChat = await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve it", "--confirm", token);
    expect(errCode(workerChat)).toBe("APPROVAL_FROM_WORKER");
    delete process.env.EFK_RUN_ID;

    // Worker env via EFK_CAPSULE_PATH in chat
    process.env.EFK_CAPSULE_PATH = "/tmp/capsule.md";
    const capsuleChat = await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve it", "--confirm", token);
    expect(errCode(capsuleChat)).toBe("APPROVAL_FROM_WORKER");
    delete process.env.EFK_CAPSULE_PATH;

    // Worker env in tty mode -> APPROVAL_REFUSED
    const ctxTty = mkCtx();
    process.env.EFK_ACTOR = "human:tester";
    await cli(ctxTty, "init", "--from", draftWithWorkflow(ctxTty, "tty"));
    await cli(ctxTty, "import-workflows", writeSampleWorkflow(ctxTty));
    process.env.EFK_RUN_ID = "run-123";
    const workerTty = await cli(ctxTty, "workflows", "approve", "deploy-service");
    expect(errCode(workerTty)).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_RUN_ID;

    // Agent actor in tty mode -> APPROVAL_REFUSED
    process.env.EFK_ACTOR = "agent:coder";
    const agentTty = await cli(ctxTty, "workflows", "approve", "deploy-service");
    expect(errCode(agentTty)).toBe("APPROVAL_REFUSED");
  });

  test("AC-3: Pending: an imported or edited workflow appears as kind workflow with a confirm token and disappears after approval; shown by a named test", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draftWithWorkflow(ctx, "chat"));
    const wfPath = writeSampleWorkflow(ctx);
    await cli(ctx, "import-workflows", wfPath);

    // After import, workflow is unapproved -> appears in pending as kind "workflow"
    let pendingRes = JSON.parse((await cli(ctx, "pending", "--json")).out) as {
      items: Array<{ kind: string; id: string; summary: string; confirm: string; command: string }>;
    };
    let wfItem = pendingRes.items.find((i) => i.kind === "workflow" && i.id === "deploy-service");
    expect(wfItem).toBeDefined();
    expect(wfItem?.summary).toContain("version new");
    expect(wfItem?.summary).toContain("changed fields:");
    expect(wfItem?.command).toContain("efk workflows approve deploy-service");

    const token = wfItem?.confirm ?? "";
    expect(token).toBe(confirmToken(readFileSync(join(ctx.root, ".factory/workflows/deploy-service.md"), "utf8")));

    // Approve it
    const app = await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "yes", "--confirm", token);
    expect(app.code).toBe(0);

    // Disappears from pending
    pendingRes = JSON.parse((await cli(ctx, "pending", "--json")).out);
    wfItem = pendingRes.items.find((i) => i.kind === "workflow" && i.id === "deploy-service");
    expect(wfItem).toBeUndefined();

    // Edit workflow file -> reappears in pending with version 1
    const p = join(ctx.root, ".factory/workflows/deploy-service.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}\nQuality bar: high\n`);

    pendingRes = JSON.parse((await cli(ctx, "pending", "--json")).out);
    wfItem = pendingRes.items.find((i) => i.kind === "workflow" && i.id === "deploy-service");
    expect(wfItem).toBeDefined();
    expect(wfItem?.summary).toContain("version 1");
    expect(wfItem?.summary).toContain("Quality bar");
  });

  test("AC-4: Gate: next() refuses a workflow-linked task with WORKFLOW_UNAPPROVED until approval, and tasks without workflow: claim as before; shown by named tests", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draftWithWorkflow(ctx, "chat"));
    const wfPath = writeSampleWorkflow(ctx);
    await cli(ctx, "import-workflows", wfPath);

    // Plan with 2 tasks: task 1 has workflow, task 2 does not
    const planPath = join(ctx.root, "plan.yaml");
    writeFileSync(planPath, [
      "id: p1",
      "tier: AUTO",
      "tasks:",
      "  - id: t1",
      "    role: engineer",
      "    workflow: deploy-service",
      "    description: deploy with workflow",
      "    checks: [tests-pass]",
      "    rubric:",
      "      - { id: R1, criterion: c1 }",
      "  - id: t2",
      "    role: engineer",
      "    description: task without workflow",
      "    checks: [tests-pass]",
      "    rubric:",
      "      - { id: R2, criterion: c2 }",
    ].join("\n"));
    expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
    const planToken = JSON.parse((await cli(ctx, "pending", "--json")).out).items.find((i: { id: string }) => i.id === "p1").confirm;
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "approve plan", "--confirm", planToken)).code).toBe(0);

    // Gated task t1: unapproved workflow -> next() fails with WORKFLOW_UNAPPROVED
    const nextRefused = await cli(ctx, "next", "--role", "engineer");
    expect(errCode(nextRefused)).toBe("WORKFLOW_UNAPPROVED");
    expect(nextRefused.err).toContain("deploy-service");

    // Approve the workflow
    const wfToken = confirmToken(readFileSync(join(ctx.root, ".factory/workflows/deploy-service.md"), "utf8"));
    expect((await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "ok", "--confirm", wfToken)).code).toBe(0);

    // Now task t1 claims successfully
    const next1 = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { task: string; run_id: string };
    expect(next1.task).toBe("p1.t1");

    // Task t2 (without workflow:) claims as before
    const next2 = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { task: string; run_id: string };
    expect(next2.task).toBe("p1.t2");
  });

  test("AC-5: Diff: efk workflows diff <id> prints the change between approved and current text; shown by a named test", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draftWithWorkflow(ctx, "chat"));
    const wfPath = writeSampleWorkflow(ctx, "Sample diff workflow");
    await cli(ctx, "import-workflows", wfPath);

    // Before approval: diff prints whole prompt / workflow prefix
    const diffInitial = (await cli(ctx, "workflows", "diff", "sample-diff-workflow")).out;
    expect(diffInitial).toContain("no approved version yet — whole workflow shown");
    expect(diffInitial).toContain("## Sample diff workflow");

    // Approve workflow
    const wfFile = join(ctx.root, ".factory/workflows/sample-diff-workflow.md");
    const token = confirmToken(readFileSync(wfFile, "utf8"));
    expect((await cli(ctx, "workflows", "approve", "sample-diff-workflow", "--by-chat", "--quote", "approve", "--confirm", token)).code).toBe(0);

    // Diff when unchanged -> empty
    const diffClean = (await cli(ctx, "workflows", "diff", "sample-diff-workflow")).out;
    expect(diffClean.trim()).toBe("");

    // Modify workflow
    writeFileSync(wfFile, `${readFileSync(wfFile, "utf8")}\nTools: terraform, git\n`);
    const diffModified = (await cli(ctx, "workflows", "diff", "sample-diff-workflow")).out;
    expect(diffModified).toContain("--- approved/sample-diff-workflow.md");
    expect(diffModified).toContain("+++ current/sample-diff-workflow.md");
    expect(diffModified).toContain("+Tools: terraform, git");
  });

  test("AC-6: Replay: board rebuilt from events.jsonl equals board.json after workflow approvals (efk resume); shown by a named test", async () => {
    const ctx = mkCtx();
    await cli(ctx, "init", "--from", draftWithWorkflow(ctx, "chat"));
    const wfPath = writeSampleWorkflow(ctx);
    await cli(ctx, "import-workflows", wfPath);

    const wfFile = join(ctx.root, ".factory/workflows/deploy-service.md");
    const token1 = confirmToken(readFileSync(wfFile, "utf8"));
    expect((await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve v1", "--confirm", token1)).code).toBe(0);

    // Mutate and approve again
    writeFileSync(wfFile, `${readFileSync(wfFile, "utf8")}\nInputs: api_token\n`);
    const token2 = confirmToken(readFileSync(wfFile, "utf8"));
    expect((await cli(ctx, "workflows", "approve", "deploy-service", "--by-chat", "--quote", "approve v2", "--confirm", token2)).code).toBe(0);

    const boardJson = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    const events = readEvents(ctx);
    const replayedBoard = replay(events);

    // board.json equals canonical json of replay
    const resumeOut = (await cli(ctx, "resume")).out;
    expect(resumeOut).toBe(boardJson);
    expect(JSON.parse(resumeOut)).toEqual(replayedBoard);
    expect(replayedBoard.workflows["deploy-service"]?.version).toBe(2);
  });

  test("AC-7: AGENTS.md human verbs, START-HERE generated reference and docs/reference.md include workflows approve; shown by file:line", () => {
    const agents = readFileSync(join(import.meta.dir, "../AGENTS.md"), "utf8");
    expect(agents).toContain("`workflows approve <id>`");

    const startHere = readFileSync(join(import.meta.dir, "../START-HERE.md"), "utf8");
    expect(startHere).toContain("`workflows approve <id>`");
    expect(startHere).toContain("### workflows\n- Usage: `efk workflows approve <id>`");

    const reference = readFileSync(join(import.meta.dir, "../docs/reference.md"), "utf8");
    expect(reference).toContain("efk workflows approve <id>");
    expect(reference).toContain("## Workflow approvals");
  });
});
