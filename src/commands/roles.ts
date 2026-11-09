import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay } from "../replay";
import { hasSecretPattern } from "../scrub";
import { mutate } from "../state";
import { assertRolePromptApprovalAllowed, founderChallenge } from "../challenge";

const BIDI_OR_HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const CONTROL_ASCII = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function ensureProduceRole(ctx: Ctx, roleId: string): void {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((x) => x.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use a configured role id.");
  if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; role prompt approval is only for PRODUCE roles.`, "Use a PRODUCE role id.");
}

function rolePromptPath(ctx: Ctx, roleId: string): string {
  return fpath(ctx, "roles", `${roleId}.md`);
}

function readRolePrompt(ctx: Ctx, roleId: string): string {
  const p = rolePromptPath(ctx, roleId);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

function rejectPrompt(line: number, why: string): never {
  throw new EfkError("ROLE_PROMPT_REJECTED", `${why} at line ${line}.`, "Edit the role prompt and retry approval.");
}

function validatePromptForApproval(body: string): void {
  const bytes = Buffer.byteLength(body);
  const lines = body.split("\n");
  if (lines.length > 120) rejectPrompt(121, "role prompt exceeds 120 lines");
  if (bytes > 8000) rejectPrompt(1, "role prompt exceeds 8000 bytes");
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    if (BIDI_OR_HIDDEN.test(line)) rejectPrompt(n, "hidden/bidi unicode is not allowed");
    if (CONTROL_ASCII.test(line)) rejectPrompt(n, "ascii control chars are not allowed");
    if (hasSecretPattern(line)) rejectPrompt(n, "secret-like content is not allowed");
  }
}

function roleReferencesFromBoard(ctx: Ctx, roleId: string): string[] {
  const b = replay(readEvents(ctx));
  const refs = b.roles[roleId]?.references ?? {};
  return Object.entries(refs)
    .sort(([a], [b2]) => a.localeCompare(b2))
    .map(([source, ref]) => `${source}@${ref.sha}`);
}

function escapeVisible(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
      continue;
    }
    if ((code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += ch;
  }
  return out;
}

function unifiedDiff(oldBody: string, newBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), "efk-roles-diff-"));
  const oldPath = join(dir, "approved.md");
  const newPath = join(dir, "current.md");
  writeFileSync(oldPath, oldBody);
  writeFileSync(newPath, newBody);
  const r = spawnSync("git", ["diff", "--no-index", "--no-color", "--unified=3", oldPath, newPath], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  const txt = (r.stdout ?? "").replaceAll(oldPath, "approved").replaceAll(newPath, "current");
  return txt === "" ? "(no changes)\n" : txt;
}

export async function rolesApprove(ctx: Ctx, roleId: string): Promise<{ ok: true }> {
  assertRolePromptApprovalAllowed();

  mutate(ctx, (tx) => {
    const role = tx.cfg.roles.find((r) => r.id === roleId);
    if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use a configured role id.");
    if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; role prompt approval is only for PRODUCE roles.`, "Use a PRODUCE role id.");
    validatePromptForApproval(readRolePrompt(ctx, roleId));
    return { ok: true as const };
  });

  const challenge_sha256 = await founderChallenge(ctx, `Approve role prompt for ${roleId}?`);

  return mutate(ctx, (tx) => {
    const role = tx.cfg.roles.find((r) => r.id === roleId);
    if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use a configured role id.");
    if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; role prompt approval is only for PRODUCE roles.`, "Use a PRODUCE role id.");
    const body = readRolePrompt(ctx, roleId);
    validatePromptForApproval(body);
    tx.emit({
      event: "role_prompt_approved",
      role: roleId,
      prompt_sha256: sha256(body),
      prompt_body: body,
      references: roleReferencesFromBoard(ctx, roleId),
      approved_via: "tty",
      challenge_sha256,
      quote_sha256: challenge_sha256,
      quote: "typed terminal challenge",
    });
    return { ok: true as const };
  });
}

export function rolesDiff(ctx: Ctx, roleId: string): string {
  ensureProduceRole(ctx, roleId);
  const b = replay(readEvents(ctx));
  const approved = b.roles[roleId]?.approved_body ?? "";
  const current = readRolePrompt(ctx, roleId);
  const prefix = b.roles[roleId]?.approved_sha256 ? "" : "(no approved version yet — whole prompt shown)\n";
  return `${prefix}${unifiedDiff(escapeVisible(approved), escapeVisible(current))}`;
}
