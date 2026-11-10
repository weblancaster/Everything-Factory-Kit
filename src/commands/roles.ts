import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay } from "../replay";
import { hasSecretPattern } from "../scrub";
import { mutate } from "../state";
import { assertConfirm, assertRolePromptApprovalAllowed, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { roleConfirm } from "./pending";
import { loadConfig } from "../config";
import { assertRoleReferencesAudited, referencesFingerprint } from "../skills";

const BIDI_OR_HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function ensureProduceRole(ctx: Ctx, roleId: string): void {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use `--role` with a configured role id.");
  if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; prompt approvals only apply to PRODUCE roles.`, "Use a PRODUCE role id.");
}

function readPromptBody(ctx: Ctx, roleId: string): string {
  return readFileSync(fpath(ctx, "roles", `${roleId}.md`), "utf8");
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

function scanPrompt(body: string): void {
  const lines = body.split("\n");
  if (lines.length > 120) throw new EfkError("ROLE_PROMPT_REJECTED", "role prompt has too many lines (line 121)", "Shorten .factory/roles/<id>.md to 120 lines or fewer.");
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    bytes += Buffer.byteLength(i === lines.length - 1 ? line : `${line}\n`);
    const lineNo = i + 1;
    if (BIDI_OR_HIDDEN.test(line)) throw new EfkError("ROLE_PROMPT_REJECTED", `hidden/bidi unicode is not allowed (line ${lineNo})`, "Remove hidden or bidi characters from the role prompt.");
    if (CONTROL_CHARS.test(line)) throw new EfkError("ROLE_PROMPT_REJECTED", `ASCII control chars are not allowed (line ${lineNo})`, "Remove control characters from the role prompt.");
    if (hasSecretPattern(line)) throw new EfkError("ROLE_PROMPT_REJECTED", `secret pattern is not allowed (line ${lineNo})`, "Remove secret-like values from the role prompt.");
    if (bytes > 8000) throw new EfkError("ROLE_PROMPT_REJECTED", `role prompt exceeds 8000 bytes (line ${lineNo})`, "Shorten .factory/roles/<id>.md to 8000 bytes or fewer.");
  }
}

function unifiedDiff(roleId: string, approved: string, current: string): string {
  const dir = mkdtempSync(join(tmpdir(), "efk-role-diff-"));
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
    if (sliced[0]?.startsWith("--- ")) sliced[0] = `--- approved/${roleId}.md`;
    const second = sliced.findIndex((l) => l.startsWith("+++ "));
    if (second >= 0) sliced[second] = `+++ current/${roleId}.md`;
    return `${sliced.join("\n").trimEnd()}\n`;
  }
  return text;
}

export function rolesDiff(ctx: Ctx, roleId: string): string {
  ensureProduceRole(ctx, roleId);
  const board = replay(readEvents(ctx));
  const approved = board.roles[roleId]?.approved_body ?? "";
  const hasApproval = Boolean(board.roles[roleId]?.approved_sha256);
  const current = readPromptBody(ctx, roleId);
  const prefix = hasApproval ? "" : "(no approved version yet — whole prompt shown)\n";
  return `${prefix}${unifiedDiff(roleId, approved, current)}`;
}

export type RoleApproveOpts = { byChat?: boolean; quote?: string; confirm?: string };

export async function rolesApprove(ctx: Ctx, roleId: string, opts: RoleApproveOpts = {}): Promise<{ ok: true }> {
  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  // Chat path: humanApprovalProof enforces approval: chat, the worker-env refusal and a non-empty quote.
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else assertRolePromptApprovalAllowed();
  ensureProduceRole(ctx, roleId);
  const what = `Role prompt ${roleId}`;
  const confirmOpts = { byChat, confirm: opts.confirm };

  const body = readPromptBody(ctx, roleId);
  scanPrompt(body);

  const preStatuses = assertRoleReferencesAudited(ctx, roleId);
  const preFingerprint = referencesFingerprint(preStatuses);
  const refsSummary = preStatuses.length === 0
    ? "Referenced skills: (none)"
    : `Referenced skills:\n${preStatuses.map((s) => `- ${s.source}@${s.sha.slice(0, 7)} [${s.tier}] ${s.verdict}`).join("\n")}`;

  const question = `Approve role prompt ${roleId}?\n${refsSummary}`;
  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, question, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, roleConfirm(ctx, roleId), what);
  } else {
    assertConfirm(confirmOpts, roleConfirm(ctx, roleId), what);
    const challenge_sha256 = await humanChallenge(ctx, question);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    const role = tx.cfg.roles.find((r) => r.id === roleId);
    if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use `--role` with a configured role id.");
    if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; prompt approvals only apply to PRODUCE roles.`, "Use a PRODUCE role id.");

    const inLockStatuses = assertRoleReferencesAudited(ctx, roleId);
    if (referencesFingerprint(inLockStatuses) !== preFingerprint)
      throw new EfkError("STATE_VERSION_CONFLICT", "Referenced skills changed while waiting for approval.", "Re-run `efk roles approve <id>`.");

    assertConfirm(confirmOpts, roleConfirm(ctx, roleId), what);
    const prompt = readPromptBody(ctx, roleId);
    const refs = tx.board().roles[roleId]?.references ?? {};
    tx.emit({
      event: "role_prompt_approved",
      role: roleId,
      prompt_sha256: sha256(prompt),
      prompt_body: prompt,
      references: Object.entries(refs).sort(([a], [b]) => a.localeCompare(b)).map(([source, ref]) => `${source}@${ref.sha}`),
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

export async function roles(ctx: Ctx, args: string[], flags: RoleApproveOpts): Promise<unknown> {
  const [sub, roleId] = args;
  switch (sub) {
    case "approve":
      if (!roleId) throw new EfkError("USAGE", "usage: efk roles approve <id>", "Run `efk --help`.");
      return rolesApprove(ctx, roleId, flags);
    case "diff":
      if (!roleId) throw new EfkError("USAGE", "usage: efk roles diff <id>", "Run `efk --help`.");
      return rolesDiff(ctx, roleId);
    default:
      throw new EfkError("USAGE", "usage: efk roles approve|diff <id>", "Run `efk --help`.");
  }
}
