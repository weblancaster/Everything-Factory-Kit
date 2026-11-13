import { readFileSync } from "node:fs";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { clusters, readRunFiles, runRows } from "../introspect";
import { assertConfirm, assertRolePromptApprovalAllowed, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { mutate } from "../state";
import { replay } from "../replay";
import { loadConfig } from "../config";
import {
  deriveLessonCandidates,
  lessonPath,
  listLessons,
  parseLessonBody,
  readLesson,
  writeLessonIfMissing,
  type LessonListEntry,
} from "../lessons";
import { lessonConfirm } from "./pending";

export type LessonsApproveOpts = { byChat?: boolean; quote?: string; confirm?: string };

function parseRoleLessonId(raw: string): { role: string; id: string } {
  const m = /^([^/]+)\/(L-[0-9a-f]{8})$/.exec(raw.trim());
  if (!m) throw new EfkError("LESSON_INVALID", `Invalid lesson id ${raw}.`, "Use format <role>/L-<8 hex>.");
  return { role: m[1]!, id: m[2]! };
}

function readLessonBodyOrThrow(ctx: Ctx, role: string, id: string): string {
  const p = lessonPath(ctx, role, id);
  try {
    return readFileSync(p, "utf8");
  } catch {
    throw new EfkError("LESSON_UNKNOWN", `Lesson ${role}/${id} not found.`, "Run `efk lessons list` to find available lessons.");
  }
}

function parseSinceMs(raw?: string): number | null {
  if (raw === undefined) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw) ? `${raw}Z` : raw;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) throw new EfkError("USAGE", "invalid --since timestamp", "Pass an ISO-8601 timestamp.");
  return ms;
}

export function lessonsPropose(ctx: Ctx, opts: { since?: string } = {}): { proposed: Array<{ role: string; id: string; path: string }> } {
  const sinceMs = parseSinceMs(opts.since);
  const events = readEvents(ctx);
  const board = replay(events);
  const rows = runRows(events, readRunFiles(fpath(ctx, "runs"))).filter((r) => sinceMs === null || Date.parse(r.claimed_ts) >= sinceMs);
  const cs = clusters(rows, { includeStale: false, allRows: rows });
  const candidates = deriveLessonCandidates(board, events, cs, sinceMs);
  const proposed = candidates
    .map((c) => writeLessonIfMissing(ctx, c))
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .map((x) => ({ role: x.role, id: x.id, path: x.path }));
  return { proposed };
}

function historyForLesson(ctx: Ctx, role: string, id: string): Array<{ ts: string; event: "lesson_approved" | "lesson_reverted"; actor: string; approved_via: "chat" | "tty" | null; quote: string | null; sha8: string; reason?: string | null }> {
  return readEvents(ctx)
    .filter((e): e is typeof e & { event: "lesson_approved" | "lesson_reverted" } => (e.event === "lesson_approved" || e.event === "lesson_reverted") && e.role === role && e.lesson_id === id)
    .map((e) => ({
      ts: e.ts,
      event: e.event,
      actor: e.actor ? `${e.actor.kind}:${e.actor.id}` : "unknown",
      approved_via: e.approved_via === "chat" || e.approved_via === "tty" ? e.approved_via : null,
      quote: e.quote ?? null,
      sha8: (e.lesson_sha256 ?? "").slice(0, 8),
      ...(e.event === "lesson_reverted" ? { reason: e.reason ?? null } : {}),
    }));
}

export function lessonsList(
  ctx: Ctx,
  opts: { role?: string; history?: boolean } = {},
): { lessons: Array<{ role: string; id: string; path: string; state: LessonListEntry["state"]; version: number; rule: string; sources: number; history?: ReturnType<typeof historyForLesson> }> } {
  const board = replay(readEvents(ctx));
  const lessons = listLessons(ctx, board, opts.role).map((l) => ({
    role: l.role,
    id: l.id,
    path: l.path,
    state: l.state,
    version: l.version,
    rule: l.rule,
    sources: l.sources.length,
    ...(opts.history ? { history: historyForLesson(ctx, l.role, l.id) } : {}),
  }));
  return { lessons };
}

export async function lessonsApprove(ctx: Ctx, roleLessonId: string, opts: LessonsApproveOpts = {}): Promise<{ ok: true }> {
  const { role, id } = parseRoleLessonId(roleLessonId);
  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  const what = `Lesson ${role}/${id}`;
  const confirmOpts = { byChat, confirm: opts.confirm };
  const body = readLessonBodyOrThrow(ctx, role, id);
  const parsed = parseLessonBody(body);
  if (!parsed.rule) throw new EfkError("LESSON_INVALID", `Lesson ${role}/${id} has an empty rule line.`, "Set the first line to a non-empty rule.");

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Approve lesson ${role}/${id}?`, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
  } else {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const challenge_sha256 = await humanChallenge(ctx, `Approve lesson ${role}/${id}?`);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const current = readLesson(ctx, role, id);
    if (!current) throw new EfkError("LESSON_UNKNOWN", `Lesson ${role}/${id} not found.`, "Run `efk lessons list` to find available lessons.");
    tx.emit({
      event: "lesson_approved",
      role,
      lesson_id: id,
      lesson_sha256: current.sha256,
      lesson_body: current.body,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

export async function lessonsRevert(ctx: Ctx, roleLessonId: string, opts: LessonsApproveOpts & { reason?: string }): Promise<{ ok: true }> {
  const { role, id } = parseRoleLessonId(roleLessonId);
  const reason = opts.reason?.trim() ?? "";
  if (!reason) throw new EfkError("LESSON_INVALID", "Missing --reason for lesson revert.", "Pass `--reason \"<text>\"`.");

  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  const what = `Lesson ${role}/${id}`;
  const confirmOpts = { byChat, confirm: opts.confirm };
  readLessonBodyOrThrow(ctx, role, id);

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, `Revert lesson ${role}/${id}?`, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
  } else {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const challenge_sha256 = await humanChallenge(ctx, `Revert lesson ${role}/${id}?`);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const body = readLessonBodyOrThrow(ctx, role, id);
    tx.emit({
      event: "lesson_reverted",
      role,
      lesson_id: id,
      lesson_sha256: sha256(body),
      reason,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

export async function lessons(
  ctx: Ctx,
  args: string[],
  opts: LessonsApproveOpts & { reason?: string; since?: string; role?: string; history?: boolean },
): Promise<unknown> {
  const [sub, id] = args;
  switch (sub) {
    case "approve":
      if (!id) throw new EfkError("USAGE", "usage: efk lessons approve <role>/<id>", "Run `efk --help`.");
      return lessonsApprove(ctx, id, opts);
    case "list":
      return lessonsList(ctx, { role: opts.role, history: opts.history });
    case "propose":
      return lessonsPropose(ctx, { since: opts.since });
    case "revert":
      if (!id) throw new EfkError("USAGE", "usage: efk lessons revert <role>/<id> --reason <text>", "Run `efk --help`.");
      return lessonsRevert(ctx, id, { ...opts, reason: opts.reason });
    default:
      throw new EfkError("USAGE", "usage: efk lessons propose|list|approve|revert ...", "Run `efk --help`.");
  }
}
