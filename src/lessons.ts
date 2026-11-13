import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Ctx } from "./ctx";
import { fpath } from "./ctx";
import { EfkError, ERROR_CODES } from "./errors";
import { readEvents } from "./events";
import { sha256 } from "./hash";
import { MIN_CLUSTER } from "./improve";
import { readRunFiles, runRows } from "./introspect";
import { replay, type Board } from "./replay";

export type LessonRef = { role: string; id: string };
export type LessonFile = LessonRef & {
  path: string;
  relPath: string;
  body: string;
  ruleLine: string;
  sources: string[];
  sha256: string;
};

export type LessonState = "proposed" | "approved" | "changed" | "reverted";

export type LessonListItem = LessonRef & {
  path: string;
  state: LessonState;
  version: number;
  ruleLine: string;
  source_count: number;
  sha256: string | null;
};

const LESSONS_DIR = "lessons";

const collapseWhitespace = (s: string): string => s.replace(/\s+/g, " ").trim();
const cut300 = (s: string): string => (s.length > 300 ? s.slice(0, 300) : s);

function lessonPath(ctx: Ctx, role: string, id: string): string {
  return fpath(ctx, LESSONS_DIR, role, `${id}.md`);
}

function taskIdFromRunId(runId: string): string | null {
  const m = /^(.*)-a\d+$/.exec(runId.trim());
  return m?.[1] ?? null;
}

function roleForTask(board: Board, taskId: string | null): string | null {
  if (!taskId) return null;
  return board.tasks[taskId]?.role ?? null;
}

function roleForRun(board: Board, runId: string, taskId: string | null = null): string | null {
  const byTask = roleForTask(board, taskId);
  if (byTask) return byTask;
  return roleForTask(board, taskIdFromRunId(runId));
}

function parseLessonBody(body: string): { ruleLine: string; sources: string[] } {
  const normalized = body.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const ruleLine = (lines[0] ?? "").trim();
  if (!ruleLine) throw new EfkError("LESSON_INVALID", "Lesson file must start with a non-empty rule line.", "Set the first line to one imperative rule.");
  if (ruleLine.length > 300) throw new EfkError("LESSON_INVALID", "Lesson rule line must be 300 chars or fewer.", "Shorten the first line to at most 300 characters.");
  if ((lines[1] ?? "") !== "") throw new EfkError("LESSON_INVALID", "Lesson file line 2 must be blank.", "Use exactly one blank line after the rule line.");
  const sourceLines = lines
    .slice(2)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (sourceLines.length === 0) throw new EfkError("LESSON_INVALID", "Lesson file must include at least one Source line.", "Add one or more lines beginning with `Source:`.");
  if (sourceLines.some((l) => !l.startsWith("Source:"))) throw new EfkError("LESSON_INVALID", "Lesson file source lines must start with `Source:`.", "Prefix each source line with `Source:`.");
  return { ruleLine, sources: sourceLines };
}

export function lessonId(role: string, ruleLine: string): string {
  return `L-${sha256(`${role}${ruleLine}`).slice(0, 8)}`;
}

export function parseLessonKey(key: string): LessonRef {
  const m = /^([^/]+)\/([^/]+)$/.exec(key.trim());
  if (!m || !m[1] || !m[2]) throw new EfkError("LESSON_INVALID", "lesson key must be <role>/<id>", "Use `efk lessons ... <role>/<id>`.");
  return { role: m[1], id: m[2] };
}

export function readLesson(ctx: Ctx, role: string, id: string): LessonFile {
  const path = lessonPath(ctx, role, id);
  if (!existsSync(path)) throw new EfkError("LESSON_UNKNOWN", `Lesson ${role}/${id} not found.`, "Run `efk lessons propose` or use `efk lessons list`.");
  const body = readFileSync(path, "utf8");
  const parsed = parseLessonBody(body);
  return {
    role,
    id,
    path,
    relPath: relative(ctx.root, path),
    body,
    ruleLine: parsed.ruleLine,
    sources: parsed.sources,
    sha256: sha256(body),
  };
}

export function listLessonFiles(ctx: Ctx, roleFilter?: string): LessonRef[] {
  const root = fpath(ctx, LESSONS_DIR);
  if (!existsSync(root)) return [];
  const roles = roleFilter ? [roleFilter] : readdirSync(root).sort();
  const out: LessonRef[] = [];
  for (const role of roles) {
    const dir = join(root, role);
    if (!existsSync(dir)) continue;
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    } catch {
      names = [];
    }
    for (const name of names) out.push({ role, id: name.slice(0, -3) });
  }
  return out;
}

export function lessonCurrentSha(ctx: Ctx, role: string, id: string): string | null {
  const p = lessonPath(ctx, role, id);
  if (!existsSync(p)) return null;
  return sha256(readFileSync(p, "utf8"));
}

export function lessonFileBody(ctx: Ctx, role: string, id: string): string {
  const p = lessonPath(ctx, role, id);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

export function lessonState(board: Board, role: string, id: string, currentSha: string | null): { state: LessonState; version: number } {
  const entry = board.lessons?.[role]?.[id];
  if (entry?.reverted) return { state: "reverted", version: entry.version };
  if (!entry || entry.approved_sha256 === null) return { state: "proposed", version: entry?.version ?? 0 };
  if (currentSha !== null && entry.approved_sha256 === currentSha) return { state: "approved", version: entry.version };
  return { state: "changed", version: entry.version };
}

function addCandidate(
  map: Map<string, { role: string; id: string; rule: string; sources: Set<string> }>,
  role: string,
  rule: string,
  source: string,
): void {
  const id = lessonId(role, rule);
  const key = `${role}/${id}`;
  const prev = map.get(key);
  if (!prev) {
    map.set(key, { role, id, rule, sources: new Set([source]) });
    return;
  }
  prev.sources.add(source);
}

function checkRule(checkId: string, sig: string): string {
  return cut300(`Before submitting, make sure check ${checkId} passes; earlier runs failed it with: ${sig}`);
}

function errorRule(code: string): string {
  const hint = ERROR_CODES[code as keyof typeof ERROR_CODES] ?? "unknown error code";
  return cut300(`Avoid ${code}: ${hint}`);
}

export function proposeLessons(ctx: Ctx, sinceMs: number | null = null): { proposed: Array<{ role: string; id: string; path: string }> } {
  const events = readEvents(ctx);
  const board = replay(events);
  const candidates = new Map<string, { role: string; id: string; rule: string; sources: Set<string> }>();

  for (const e of events) {
    if (e.event !== "release_rejected") continue;
    if (sinceMs !== null) {
      const t = Date.parse(e.ts);
      if (Number.isNaN(t) || t < sinceMs) continue;
    }
    const reasonRaw = typeof e.reason === "string" ? e.reason : "";
    if (reasonRaw.trim() === "") continue;
    const role = roleForRun(board, e.run_id ?? "", e.task_id ?? null);
    if (!role) continue;
    const runId = e.run_id ?? "(unknown run)";
    const taskId = e.task_id ?? taskIdFromRunId(runId) ?? "(unknown task)";
    const rule = cut300(collapseWhitespace(reasonRaw));
    const source = `Source: release rejected ${runId} (${taskId}): ${JSON.stringify(reasonRaw)}`;
    addCandidate(candidates, role, rule, source);
  }

  const allRows = runRows(events, readRunFiles(fpath(ctx, "runs")));
  const rows = allRows.filter((r) => sinceMs === null || Date.parse(r.claimed_ts) >= sinceMs);
  const perRole = new Map<string, { runs: Set<string>; lastTs: string }>();
  const addRoleKey = (role: string, key: string, runId: string, claimedTs: string) => {
    const k = `${role}\u0000${key}`;
    const prev = perRole.get(k);
    if (!prev) {
      perRole.set(k, { runs: new Set([runId]), lastTs: claimedTs });
      return;
    }
    prev.runs.add(runId);
    if (claimedTs > prev.lastTs) prev.lastTs = claimedTs;
  };

  for (const row of rows) {
    if (row.outcome === null || row.outcome === "verified_pass" || row.outcome === "checkpoint_pass") continue;
    const role = roleForRun(board, row.run_id, row.task_id);
    if (!role) continue;
    for (const checkId of new Set(row.failed_checks)) {
      const sig = row.check_signatures?.[checkId] ?? "unknown";
      addRoleKey(role, `check:${checkId}: ${sig}`, row.run_id, row.claimed_ts);
    }
    if (row.error_code) addRoleKey(role, `error:${row.error_code}`, row.run_id, row.claimed_ts);
  }

  for (const [k, v] of perRole.entries()) {
    if (v.runs.size < MIN_CLUSTER) continue;
    const [role, key] = k.split("\u0000");
    if (!role || !key) continue;
    if (key.startsWith("check:")) {
      const m = /^check:([^:]+):\s*(.+)$/.exec(key);
      if (!m || !m[1] || !m[2]) continue;
      const rule = checkRule(m[1], m[2]);
      const source = `Source: ${key} in runs ${[...v.runs].sort().join(", ")}`;
      addCandidate(candidates, role, rule, source);
      continue;
    }
    if (key.startsWith("error:")) {
      const code = key.slice("error:".length).trim();
      if (!code) continue;
      const rule = errorRule(code);
      const source = `Source: ${key} in runs ${[...v.runs].sort().join(", ")}`;
      addCandidate(candidates, role, rule, source);
    }
  }

  const proposed: Array<{ role: string; id: string; path: string }> = [];
  for (const c of [...candidates.values()].sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id))) {
    const path = lessonPath(ctx, c.role, c.id);
    if (existsSync(path)) continue;
    mkdirSync(fpath(ctx, LESSONS_DIR, c.role), { recursive: true });
    const body = `${c.rule}\n\n${[...c.sources].sort().join("\n")}\n`;
    writeFileSync(path, body);
    proposed.push({ role: c.role, id: c.id, path: relative(ctx.root, path) });
  }
  return { proposed };
}

export function lessonsList(ctx: Ctx, roleFilter?: string): { lessons: LessonListItem[]; history: Array<Record<string, unknown>> } {
  const events = readEvents(ctx);
  const board = replay(events);
  const fromFiles = listLessonFiles(ctx, roleFilter);
  const refs = new Map<string, LessonRef>();
  for (const ref of fromFiles) refs.set(`${ref.role}/${ref.id}`, ref);
  for (const [role, ids] of Object.entries(board.lessons ?? {})) {
    if (roleFilter && role !== roleFilter) continue;
    for (const id of Object.keys(ids)) refs.set(`${role}/${id}`, { role, id });
  }

  const lessons: LessonListItem[] = [];
  for (const ref of [...refs.values()].sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id))) {
    const p = lessonPath(ctx, ref.role, ref.id);
    const currentSha = lessonCurrentSha(ctx, ref.role, ref.id);
    const entry = board.lessons?.[ref.role]?.[ref.id];
    const { state, version } = lessonState(board, ref.role, ref.id, currentSha);

    let ruleLine = "";
    let sourceCount = 0;
    if (existsSync(p)) {
      try {
        const parsed = parseLessonBody(readFileSync(p, "utf8"));
        ruleLine = parsed.ruleLine;
        sourceCount = parsed.sources.length;
      } catch {
        ruleLine = "(invalid lesson file)";
        sourceCount = 0;
      }
    } else if (entry?.approved_body) {
      try {
        const parsed = parseLessonBody(entry.approved_body);
        ruleLine = parsed.ruleLine;
        sourceCount = parsed.sources.length;
      } catch {
        ruleLine = "(invalid approved lesson body)";
      }
    }

    lessons.push({
      role: ref.role,
      id: ref.id,
      path: relative(ctx.root, p),
      state,
      version,
      ruleLine,
      source_count: sourceCount,
      sha256: currentSha,
    });
  }

  const history = events
    .filter((e) => (e.event === "lesson_approved" || e.event === "lesson_reverted") && e.role && e.lesson_id)
    .filter((e) => !roleFilter || e.role === roleFilter)
    .map((e) => ({
      ts: e.ts,
      event: e.event,
      role: e.role,
      id: e.lesson_id,
      actor: e.actor,
      approved_via: e.approved_via,
      quote: e.quote,
      reason: e.reason,
      sha8: (e.lesson_sha256 ?? "").slice(0, 8),
    }));

  return { lessons, history };
}
