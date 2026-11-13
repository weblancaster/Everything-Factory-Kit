import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { mutate } from "../state";
import { loadConfig } from "../config";
import { assertConfirm, assertRolePromptApprovalAllowed, humanApprovalProof, humanChallenge, type ApprovalProof, confirmToken } from "../challenge";
import { lessonFileBody, lessonsList, parseLessonKey, proposeLessons, readLesson } from "../lessons";

export type LessonsFlags = {
  since?: string;
  role?: string;
  history?: boolean;
  byChat?: boolean;
  quote?: string;
  confirm?: string;
  reason?: string;
};

const parseIsoMs = (value: string): number => {
  const raw = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw) ? `${raw}Z` : raw;
  return Date.parse(normalized);
};

function lessonConfirm(ctx: Ctx, role: string, id: string): string {
  return confirmToken(lessonFileBody(ctx, role, id));
}

export async function lessonsApprove(ctx: Ctx, key: string, opts: { byChat?: boolean; quote?: string; confirm?: string } = {}): Promise<{ ok: true }> {
  const { role, id } = parseLessonKey(key);
  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  readLesson(ctx, role, id);
  const what = `Lesson ${role}/${id}`;
  const question = `Approve lesson ${role}/${id}?`;
  const confirmOpts = { byChat, confirm: opts.confirm };

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, question, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
  } else {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const challenge_sha256 = await humanChallenge(ctx, question);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const current = readLesson(ctx, role, id);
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

export async function lessonsRevert(ctx: Ctx, key: string, opts: { reason?: string; byChat?: boolean; quote?: string; confirm?: string } = {}): Promise<{ ok: true }> {
  const { role, id } = parseLessonKey(key);
  const reason = opts.reason?.trim() ?? "";
  if (!reason) throw new EfkError("USAGE", "missing --reason <text>", "Run `efk lessons revert <role>/<id> --reason \"<why>\"`.");

  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  readLesson(ctx, role, id);
  const what = `Lesson ${role}/${id}`;
  const question = `Revert lesson ${role}/${id}?`;
  const confirmOpts = { byChat, confirm: opts.confirm };

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, question, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
  } else {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const challenge_sha256 = await humanChallenge(ctx, question);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, lessonConfirm(ctx, role, id), what);
    const current = readLesson(ctx, role, id);
    tx.emit({
      event: "lesson_reverted",
      role,
      lesson_id: id,
      lesson_sha256: current.sha256,
      reason,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

export async function lessons(ctx: Ctx, args: string[], flags: LessonsFlags): Promise<unknown> {
  const [sub, id] = args;
  switch (sub) {
    case "approve":
      if (!id) throw new EfkError("USAGE", "usage: efk lessons approve <role>/<id>", "Run `efk --help`.");
      return lessonsApprove(ctx, id, { byChat: flags.byChat, quote: flags.quote, confirm: flags.confirm });
    case "list": {
      const listed = lessonsList(ctx, flags.role);
      return flags.history ? listed : { lessons: listed.lessons };
    }
    case "propose": {
      const sinceMs = flags.since === undefined ? null : parseIsoMs(flags.since);
      if (sinceMs !== null && Number.isNaN(sinceMs)) throw new EfkError("USAGE", "invalid --since timestamp", "Pass an ISO-8601 timestamp.");
      return proposeLessons(ctx, sinceMs);
    }
    case "revert":
      if (!id) throw new EfkError("USAGE", "usage: efk lessons revert <role>/<id> --reason <text>", "Run `efk --help`.");
      return lessonsRevert(ctx, id, { reason: flags.reason, byChat: flags.byChat, quote: flags.quote, confirm: flags.confirm });
    default:
      throw new EfkError("USAGE", "usage: efk lessons propose|list|approve|revert", "Run `efk --help`.");
  }
}
