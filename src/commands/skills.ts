import { existsSync, readFileSync } from "node:fs";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { loadConfig } from "../config";
import { skillApprovalChallenge } from "../challenge";
import { readEvents } from "../events";
import { replay, type Board } from "../replay";
import { mutate, needsMigrate } from "../state";
import {
  deriveTerms,
  firstHeading,
  loadSkillFromSource,
  scanSkillFiles,
  sourceDisplay,
  storeSkillFiles,
  suggestSkills,
} from "../skills";

function requireProduceRole(ctx: Ctx, roleId: string): void {
  const cfg = loadConfig(ctx);
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "See .factory/efk.yaml.");
  if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}.`, "Skills are only allowed on PRODUCE roles.");
}

function board(ctx: Ctx): Board {
  return replay(readEvents(ctx));
}

function workflowTitles(ctx: Ctx): string[] {
  return readEvents(ctx)
    .filter((e) => e.event === "workflow_imported" && typeof e.workflow_title === "string")
    .map((e) => e.workflow_title as string);
}

function computeTerms(ctx: Ctx, roleId: string | undefined, query: string | undefined): string[] {
  if (query && query.trim() !== "") return deriveTerms(query);
  if (!roleId) return [];
  const rolePath = fpath(ctx, "roles", `${roleId}.md`);
  const heading = existsSync(rolePath) ? firstHeading(readFileSync(rolePath, "utf8")) : "";
  const combined = [heading, roleId, ...workflowTitles(ctx)].filter(Boolean).join(" ");
  const t = deriveTerms(combined);
  return t.length > 0 ? t : deriveTerms(roleId);
}

export function skillsSuggest(ctx: Ctx, opts: { role?: string; query?: string; json?: boolean }): string | unknown[] {
  if (opts.role) requireProduceRole(ctx, opts.role);
  const terms = computeTerms(ctx, opts.role, opts.query);
  if (terms.length === 0) throw new EfkError("USAGE", "no search terms", "pass --query");
  const picks = suggestSkills(terms);
  if (opts.json) {
    return picks.map((p) => ({
      source: sourceDisplay(p.ownerRepo, p.dir, p.sha),
      name: p.name,
      description: p.description,
      stars: p.stars,
      pushed_at: p.pushed_at,
      license: p.license,
    }));
  }
  if (picks.length === 0) return "No safe skill suggestions found.\n";
  return `${picks
    .map((p) => `${sourceDisplay(p.ownerRepo, p.dir, p.sha)}\n  ${p.name}${p.description ? ` — ${p.description}` : ""}\n  stars=${p.stars} pushed_at=${p.pushed_at} license=${p.license ?? "unknown"}`)
    .join("\n")}\n`;
}

export function skillsList(ctx: Ctx): unknown {
  return board(ctx).skills;
}

export function skillsAdd(ctx: Ctx, source: string, roleId: string): { ok: true; name: string; source: string; sha: string; dir_sha256: string } {
  requireProduceRole(ctx, roleId);
  const loaded = loadSkillFromSource(source);
  const scan = scanSkillFiles(loaded.files);
  if (scan.reasons.length > 0) throw new EfkError("SKILL_REJECTED", `Skill rejected: ${scan.reasons.join("; ")}`);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(scan.name)) throw new EfkError("SKILL_REJECTED", `Invalid skill name: ${scan.name || "(missing)"}`);

  const current = board(ctx).skills[scan.name];
  if (current && current.dir_sha256 !== scan.dir_sha256 && Object.keys(current.roles).length > 0)
    throw new EfkError("SKILL_NAME_TAKEN", `${scan.name} already attached to roles.`);

  return mutate(ctx, (tx) => {
    const live = tx.board().skills[scan.name];
    if (live?.roles[roleId]) {
      return { ok: true as const, name: scan.name, source: loaded.source, sha: loaded.sha, dir_sha256: scan.dir_sha256 };
    }
    if (live && live.dir_sha256 !== scan.dir_sha256 && Object.keys(live.roles).length > 0)
      throw new EfkError("SKILL_NAME_TAKEN", `${scan.name} already attached to roles.`);

    storeSkillFiles(ctx, scan.dir_sha256, loaded.files);
    tx.emit({
      event: "skill_proposed",
      role: roleId,
      skill_name: scan.name,
      skill_source: loaded.source,
      skill_sha: loaded.sha,
      skill_dir_sha256: scan.dir_sha256,
      skill_files: scan.file_hashes,
    });
    return { ok: true as const, name: scan.name, source: loaded.source, sha: loaded.sha, dir_sha256: scan.dir_sha256 };
  });
}

export async function skillsApprove(ctx: Ctx, name: string, roleId: string, opts: { byChat?: boolean } = {}): Promise<{ ok: true }> {
  if (opts.byChat) throw new EfkError("USAGE", "skills approve does not support --by-chat", "Run `efk skills approve <name> --role <id>` in your terminal.");
  requireProduceRole(ctx, roleId);
  if (needsMigrate(ctx)) throw new EfkError("LOG_NEEDS_MIGRATE", "This log is v1.", "Run `efk migrate` before mutating commands.");
  const b = board(ctx).skills[name];
  if (!b || b.roles[roleId] !== "pending") throw new EfkError("INVALID_STATE", `${name} is not pending for role ${roleId}.`, "Add the skill first, then approve it.");

  const challenge_sha256 = await skillApprovalChallenge(ctx, `Approve skill ${name} for role ${roleId}?`);

  return mutate(ctx, (tx) => {
    const live = tx.board().skills[name];
    if (!live) throw new EfkError("INVALID_STATE", `${name} no longer exists.`, "Run `efk skills list` and retry.");
    if (live.roles[roleId] === "approved") return { ok: true as const };
    if (live.roles[roleId] !== "pending") throw new EfkError("INVALID_STATE", `${name} is not pending for ${roleId}.`, "Run `efk skills add` first.");
    tx.emit({
      event: "skill_approved",
      role: roleId,
      skill_name: name,
      approved_via: "tty",
      challenge_sha256,
      quote: "typed terminal challenge",
      quote_sha256: challenge_sha256,
    });
    return { ok: true as const };
  });
}

export function skillsRemove(ctx: Ctx, name: string, roleId?: string): { ok: true } {
  if (roleId) requireProduceRole(ctx, roleId);
  return mutate(ctx, (tx) => {
    const s = tx.board().skills[name];
    if (!s) throw new EfkError("SKILL_NOT_FOUND", `No skill named ${name}.`, "Use `efk skills list`.");
    if (roleId && !s.roles[roleId]) throw new EfkError("SKILL_NOT_FOUND", `${name} is not attached to role ${roleId}.`, "Use `efk skills list`.");
    tx.emit({ event: "skill_removed", skill_name: name, role: roleId ?? null });
    return { ok: true as const };
  });
}
