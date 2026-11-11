import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay } from "../replay";
import { mutate } from "../state";
import { assertConfirm, assertRolePromptApprovalAllowed, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { workflowConfirm } from "./pending";
import { loadConfig } from "../config";

function readWorkflowBody(ctx: Ctx, workflowId: string): string {
  const p = fpath(ctx, "workflows", `${workflowId}.md`);
  if (!existsSync(p)) {
    throw new EfkError("USAGE", `Workflow ${workflowId} not found in .factory/workflows/.`, "Run `efk import-workflows` first.");
  }
  return readFileSync(p, "utf8");
}

function escapeLine(line: string): string {
  return line.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|[\x00-\x1F\x7F]/g, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x0d || code === 0x09) return ch;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function escapePrompt(text: string): string {
  return text.split("\n").map(escapeLine).join("\n");
}

function unifiedDiff(workflowId: string, approved: string, current: string): string {
  const dir = mkdtempSync(join(tmpdir(), "efk-workflow-diff-"));
  const left = join(dir, "approved.txt");
  const right = join(dir, "current.txt");
  writeFileSync(left, escapePrompt(approved));
  writeFileSync(right, escapePrompt(current));
  const out = spawnSync("git", ["diff", "--no-index", "--unified=3", "--", left, right], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  if (out.status === 0) return "";
  const text = out.stdout || "";
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.startsWith("--- "));
  if (first >= 0) {
    const sliced = lines.slice(first);
    if (sliced[0]?.startsWith("--- ")) sliced[0] = `--- approved/${workflowId}.md`;
    const second = sliced.findIndex((l) => l.startsWith("+++ "));
    if (second >= 0) sliced[second] = `+++ current/${workflowId}.md`;
    return `${sliced.join("\n").trimEnd()}\n`;
  }
  return text;
}

export function workflowsDiff(ctx: Ctx, workflowId: string): string {
  loadConfig(ctx);
  const board = replay(readEvents(ctx));
  const approved = board.workflows[workflowId]?.approved_body ?? "";
  const hasApproval = Boolean(board.workflows[workflowId]?.approved_sha256);
  const current = readWorkflowBody(ctx, workflowId);
  const prefix = hasApproval ? "" : "(no approved version yet — whole workflow shown)\n";
  return `${prefix}${unifiedDiff(workflowId, approved, current)}`;
}

export type WorkflowApproveOpts = { byChat?: boolean; quote?: string; confirm?: string };

export async function workflowsApprove(ctx: Ctx, workflowId: string, opts: WorkflowApproveOpts = {}): Promise<{ ok: true }> {
  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  // Ensure file exists
  readWorkflowBody(ctx, workflowId);

  const what = `Workflow ${workflowId}`;
  const confirmOpts = { byChat, confirm: opts.confirm };
  const question = `Approve workflow ${workflowId}?`;

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, question, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
  } else {
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
    const challenge_sha256 = await humanChallenge(ctx, question);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
    const body = readWorkflowBody(ctx, workflowId);
    tx.emit({
      event: "workflow_approved",
      workflow_id: workflowId,
      workflow_sha256: sha256(body),
      workflow_body: body,
      prompt_body: body,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

export async function workflows(ctx: Ctx, args: string[], flags: WorkflowApproveOpts): Promise<unknown> {
  const [sub, workflowId] = args;
  switch (sub) {
    case "approve":
      if (!workflowId) throw new EfkError("USAGE", "usage: efk workflows approve <id>", "Run `efk --help`.");
      return workflowsApprove(ctx, workflowId, flags);
    case "diff":
      if (!workflowId) throw new EfkError("USAGE", "usage: efk workflows diff <id>", "Run `efk --help`.");
      return workflowsDiff(ctx, workflowId);
    default:
      throw new EfkError("USAGE", "usage: efk workflows approve|diff <id>", "Run `efk --help`.");
  }
}
