import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fpath, type Ctx } from "./ctx";
import { ERROR_CODES } from "./errors";
import { sha256 } from "./hash";
import { MIN_CLUSTER } from "./improve";
import type { Cluster } from "./introspect";
import type { Envelope } from "./events";
import type { Board, LessonBoardEntry } from "./replay";

export type LessonFile = {
  role: string;
  id: string;
  path: string;
  body: string;
  sha256: string;
  rule: string;
  sources: string[];
};

export type LessonState = "proposed" | "approved" | "changed" | "reverted";

export type LessonListEntry = LessonFile & {
  state: LessonState;
  version: number;
};

export type LessonCandidate = {
  role: string;
  id: string;
  rule: string;
  sources: string[];
};

const RUN_TASK_ID = /-a\d+$/;

export const lessonId = (role: string, rule: string): string => `L-${sha256(`${role}${rule}`).slice(0, 8)}`;

export function normalizeRuleLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= 300 ? collapsed : collapsed.slice(0, 300);
}

export function lessonPath(ctx: Ctx, role: string, id: string): string {
  return fpath(ctx, "lessons", role, `${id}.md`);
}

export function parseLessonBody(body: string): { rule: string; sources: string[] } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const rule = (lines[0] ?? "").trim();
  const sources = lines.filter((line) => line.startsWith("Source:"));
  return { rule, sources };
}

export function lessonBody(rule: string, sources: string[]): string {
  const cleanSources = sources.map((s) => s.trim()).filter((s) => s.length > 0);
  return `${rule}\n\n${cleanSources.join("\n")}\n`;
}

function roleFromRun(board: Board, runId: string): string | null {
  const taskId = runId.replace(RUN_TASK_ID, "");
  return board.tasks[taskId]?.role ?? null;
}

function addCandidate(acc: Map<string, LessonCandidate>, role: string, rule: string, source: string): void {
  const normalized = normalizeRuleLine(rule);
  if (!normalized) return;
  const id = lessonId(role, normalized);
  const key = `${role}/${id}`;
  const prev = acc.get(key);
  if (!prev) {
    acc.set(key, { role, id, rule: normalized, sources: [source] });
    return;
  }
  if (!prev.sources.includes(source)) prev.sources.push(source);
}

export function deriveLessonCandidates(board: Board, events: readonly Envelope[], cs: readonly Cluster[], sinceMs: number | null = null): LessonCandidate[] {
  const out = new Map<string, LessonCandidate>();

  for (const e of events) {
    if (e.event !== "release_rejected") continue;
    if (sinceMs !== null) {
      const t = Date.parse(e.ts);
      if (Number.isNaN(t) || t < sinceMs) continue;
    }
    const reasonRaw = typeof e.reason === "string" ? e.reason : "";
    if (!reasonRaw.trim()) continue;
    const role = e.task_id ? board.tasks[e.task_id]?.role ?? null : (e.run_id ? roleFromRun(board, e.run_id) : null);
    if (!role) continue;
    const runId = e.run_id ?? "(unknown-run)";
    const taskId = e.task_id ?? runId.replace(RUN_TASK_ID, "");
    addCandidate(out, role, reasonRaw, `Source: release rejected ${runId} (${taskId}): ${JSON.stringify(reasonRaw)}`);
  }

  for (const c of cs) {
    if (c.key.startsWith("criterion:") || c.key.startsWith("outcome:")) continue;
    const byRole = new Map<string, string[]>();
    for (const runId of c.runs) {
      const role = roleFromRun(board, runId);
      if (!role) continue;
      const runs = byRole.get(role) ?? [];
      runs.push(runId);
      byRole.set(role, runs);
    }

    for (const [role, runs] of byRole) {
      if (runs.length < MIN_CLUSTER) continue;
      if (c.key.startsWith("check:")) {
        const m = /^check:([^:]+):\s*(.+)$/.exec(c.key);
        if (!m) continue;
        const checkId = m[1] ?? "";
        const sig = m[2] ?? "unknown";
        addCandidate(out, role, `Before submitting, make sure check ${checkId} passes; earlier runs failed it with: ${sig}`, `Source: ${c.key} in runs ${runs.join(", ")}`);
      } else if (c.key.startsWith("error:")) {
        const code = c.key.slice("error:".length).trim();
        if (!code) continue;
        const hint = ERROR_CODES[code as keyof typeof ERROR_CODES] ?? "Fix the root cause and retry.";
        addCandidate(out, role, `Avoid ${code}: ${hint}`, `Source: ${c.key} in runs ${runs.join(", ")}`);
      }
    }
  }

  return [...out.values()].sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));
}

export function writeLessonIfMissing(ctx: Ctx, c: LessonCandidate): LessonFile | null {
  const fullPath = lessonPath(ctx, c.role, c.id);
  if (existsSync(fullPath)) return null;
  mkdirSync(fpath(ctx, "lessons", c.role), { recursive: true });
  const body = lessonBody(c.rule, c.sources);
  writeFileSync(fullPath, body);
  return {
    role: c.role,
    id: c.id,
    path: `.factory/lessons/${c.role}/${c.id}.md`,
    body,
    sha256: sha256(body),
    rule: c.rule,
    sources: c.sources,
  };
}

function boardLesson(board: Board, role: string, id: string): LessonBoardEntry | undefined {
  return board.lessons?.[role]?.[id];
}

export function resolveLessonState(board: Board, file: LessonFile): { state: LessonState; version: number } {
  const entry = boardLesson(board, file.role, file.id);
  if (entry?.reverted) return { state: "reverted", version: entry.version };
  if (entry && entry.approved_sha256 === file.sha256) return { state: "approved", version: entry.version };
  if (entry && entry.approved_sha256 !== null && entry.approved_sha256 !== file.sha256) return { state: "changed", version: entry.version };
  return { state: "proposed", version: entry?.version ?? 0 };
}

export function readLesson(ctx: Ctx, role: string, id: string): LessonFile | null {
  const p = lessonPath(ctx, role, id);
  if (!existsSync(p)) return null;
  const body = readFileSync(p, "utf8");
  const parsed = parseLessonBody(body);
  return {
    role,
    id,
    path: `.factory/lessons/${role}/${id}.md`,
    body,
    sha256: sha256(body),
    rule: parsed.rule,
    sources: parsed.sources,
  };
}

export function listLessons(ctx: Ctx, board: Board, roleFilter?: string): LessonListEntry[] {
  const root = fpath(ctx, "lessons");
  if (!existsSync(root)) return [];
  const roles = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((r) => !roleFilter || r === roleFilter)
    .sort();

  const out: LessonListEntry[] = [];
  for (const role of roles) {
    const dir = join(root, role);
    const files = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".md"))
      .map((d) => d.name)
      .sort();
    for (const fileName of files) {
      const id = fileName.replace(/\.md$/, "");
      const file = readLesson(ctx, role, id);
      if (!file) continue;
      const resolved = resolveLessonState(board, file);
      out.push({ ...file, state: resolved.state, version: resolved.version });
    }
  }
  return out;
}
