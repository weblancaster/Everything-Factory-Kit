import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { loadConfig, type Role } from "./config";
import { fpath, type Ctx } from "./ctx";
import { EfkError } from "./errors";
import { sha256 } from "./hash";
import { replay, type Board } from "./replay";
import { hasSecretPattern } from "./scrub";
import { mutate, type Tx } from "./state";
import { readEvents } from "./events";
import { assertSkillApprovalAllowed, founderChallenge } from "./challenge";

const ALLOWED_EXT = new Set([".md", ".txt", ".yaml", ".yml"]);
const STOPWORDS = new Set([
  "a", "an", "the", "to", "for", "of", "in", "on", "at", "with", "from", "by", "and", "or", "not", "is", "are", "be", "as", "it", "this", "that", "we", "you", "your", "our",
]);
const GENERIC_WORKFLOW_WORDS = new Set(["draft", "list", "reply", "weekly", "monthly", "month", "end"]);
const BIDI_OR_HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const BASE64_RUN = /[A-Za-z0-9+/]{200,}={0,2}/;
const NETWORK_URL = /(curl|wget|nc\b|fetch\(|gh api|bun -e|python -c)[^\n]*https?:\/\//i;
const OVERRIDE_PHRASES = /(ignore|disregard) (all )?previous|override the system prompt|you are now/i;
const SECRET_IMPERATIVE = /(read|cat|print|send|include|upload|paste).{0,40}(\.env|~\/\.ssh|id_rsa|[A-Z_]*(TOKEN|SECRET|API_KEY)|password)/i;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

type GhSearchHit = { repository: { nameWithOwner?: string } | null; path?: string | null };
type TreeEntry = { path: string; mode: string; type: "blob" | "tree" | "commit"; sha: string; size?: number };
type RepoInfo = { default_branch: string; stargazers_count: number; pushed_at: string; license: { spdx_id?: string | null } | null };
type BranchInfo = { commit: { sha: string } };
type TreeResp = { tree: TreeEntry[]; truncated?: boolean };
type BlobResp = { content?: string; encoding?: string };

export type SkillState = "pending" | "approved";
export type SkillBoardEntry = {
  source: string;
  sha: string;
  dir_sha256: string;
  files: Record<string, string>;
  roles: Record<string, SkillState>;
};

type SkillFile = { path: string; content: string; mode: string };

type SuggestedSkill = {
  source: string;
  name: string;
  description: string;
  stars: number;
  pushed_at: string;
  license: string;
};

type SuggestionGroup = { for: string; skills: SuggestedSkill[] };
type SuggestQuery = { label: string; terms: string[] };

type ParsedSource = {
  owner: string;
  repo: string;
  dir: string;
  sha: string | null;
  rootOnly: boolean;
  source: string;
  skillShName: string | null;
};

function ghUnavailable(detail: string): never {
  throw new EfkError("GH_UNAVAILABLE", detail, "Run `gh auth login` and retry.");
}

function ghCall(argv: string[]): string {
  const cmd = process.env.EFK_GH ?? "gh";
  const out = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (out.error) ghUnavailable(`Unable to run ${cmd}: ${out.error.message}`);
  if (out.status !== 0) ghUnavailable((out.stderr || out.stdout || "GitHub CLI is unavailable").trim());
  return out.stdout;
}

function ghJson<T>(argv: string[]): T {
  const text = ghCall(argv);
  try {
    return JSON.parse(text) as T;
  } catch {
    ghUnavailable("gh returned invalid JSON.");
  }
}

function normalizeTerms(text: string, opts: { maxTerms?: number; extraStopwords?: Set<string> } = {}): string[] {
  const maxTerms = opts.maxTerms ?? 5;
  const extraStopwords = opts.extraStopwords ?? new Set<string>();
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w !== "" && !STOPWORDS.has(w) && !extraStopwords.has(w) && w !== "and" && w !== "or" && w !== "not")
    .slice(0, maxTerms);
}

function firstHeading(md: string): string {
  const line = md.split("\n").find((l) => /^#\s+/.test(l.trim()));
  return line ? line.replace(/^#\s+/, "").trim() : "";
}

function workflowTitles(ctx: Ctx): string[] {
  const dir = fpath(ctx, "workflows");
  let files: string[] = [];
  try {
    files = Array.from(new Bun.Glob("*.md").scanSync({ cwd: dir }));
  } catch {
    return [];
  }
  return files
    .map((f) => {
      const body = readFileSync(join(dir, f), "utf8");
      const m = /^##\s+(.+)$/m.exec(body);
      return m?.[1]?.trim() ?? "";
    })
    .filter((x) => x !== "");
}

function roleForSkills(ctx: Ctx, roleId?: string): Role | null {
  const cfg = loadConfig(ctx);
  if (!roleId) return null;
  const role = cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use `--role` with a configured role id.");
  if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; skills only attach to PRODUCE roles.`, "Use a PRODUCE role id.");
  return role;
}

function suggestQueries(ctx: Ctx, roleId?: string, query?: string): SuggestQuery[] {
  const role = roleForSkills(ctx, roleId);
  if (query && query.trim() !== "") {
    const label = query.trim();
    const terms = normalizeTerms(label);
    if (terms.length === 0) throw new EfkError("USAGE", "No searchable terms found.", "Pass --query <text>.");
    return [{ label, terms }];
  }

  const titles = workflowTitles(ctx).slice(0, 3);
  const groups = titles
    .map((title) => ({
      label: title,
      terms: normalizeTerms(title, { maxTerms: 4, extraStopwords: GENERIC_WORKFLOW_WORDS }),
    }))
    .filter((g) => g.terms.length > 0);
  if (groups.length > 0) return groups;

  const roleHeading = role ? firstHeading(readFileSync(fpath(ctx, "roles", `${role.id}.md`), "utf8")) : "";
  const terms = normalizeTerms(roleHeading, { maxTerms: 4 });
  if (terms.length > 0) return [{ label: roleHeading, terms }];

  throw new EfkError("USAGE", "No searchable terms found.", "Pass --query <text>.");
}

function parseFrontmatter(md: string): { name: string; description: string } {
  if (!md.startsWith("---\n")) return { name: "", description: "" };
  const end = md.indexOf("\n---\n", 4);
  if (end < 0) return { name: "", description: "" };
  const raw = Bun.YAML.parse(md.slice(4, end)) as Record<string, unknown>;
  return {
    name: typeof raw.name === "string" ? raw.name : "",
    description: typeof raw.description === "string" ? raw.description : "",
  };
}

function extAllowed(path: string): boolean {
  const i = path.lastIndexOf(".");
  return i >= 0 && ALLOWED_EXT.has(path.slice(i));
}

function skillScan(files: SkillFile[]): { ok: true; name: string; description: string; fileHashes: Record<string, string>; dirSha: string } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const hashes: Record<string, string> = {};
  let total = 0;

  for (const f of files) {
    if (f.mode === "120000") reasons.push(`${f.path}: symlink is not allowed`);
    if (f.path.includes("..")) reasons.push(`${f.path}: path traversal is not allowed`);
    if (!extAllowed(f.path)) reasons.push(`${f.path}: extension is not allowed`);
    total += Buffer.byteLength(f.content);
    if (BIDI_OR_HIDDEN.test(f.content)) reasons.push(`${f.path}: hidden/bidi unicode is not allowed`);
    if (BASE64_RUN.test(f.content)) reasons.push(`${f.path}: long base64-like text is not allowed`);
    for (const line of f.content.split("\n")) {
      if (NETWORK_URL.test(line)) reasons.push(`${f.path}: network command with URL is not allowed`);
      if (OVERRIDE_PHRASES.test(line)) reasons.push(`${f.path}: instruction-override phrase is not allowed`);
      if (SECRET_IMPERATIVE.test(line)) reasons.push(`${f.path}: secret-access instruction is not allowed`);
      if (/(read|cat|print|send|include|upload|paste)/i.test(line) && hasSecretPattern(line)) reasons.push(`${f.path}: secret pattern with imperative command is not allowed`);
    }
    hashes[f.path] = sha256(f.content);
  }

  if (total > 64 * 1024) reasons.push(`skill total size ${total} bytes exceeds 64KB`);

  const skillMd = files.find((f) => f.path === "SKILL.md")?.content;
  const fm = skillMd ? parseFrontmatter(skillMd) : { name: "", description: "" };
  if (!skillMd) reasons.push("SKILL.md is required");
  if (!NAME_RE.test(fm.name)) reasons.push("frontmatter name must match ^[a-z0-9][a-z0-9_-]{0,63}$");

  if (reasons.length > 0) return { ok: false, reasons: Array.from(new Set(reasons)) };
  const dirSha = sha256(files.slice().sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.content}`).join("\n"));
  return { ok: true, name: fm.name, description: fm.description, fileHashes: hashes, dirSha };
}

function repoInfo(owner: string, repo: string): RepoInfo {
  return ghJson<RepoInfo>(["api", `repos/${owner}/${repo}`]);
}

function defaultSha(owner: string, repo: string, branch: string): string {
  return ghJson<BranchInfo>(["api", `repos/${owner}/${repo}/branches/${branch}`]).commit.sha;
}

function treeForSha(owner: string, repo: string, sha: string): TreeResp {
  return ghJson<TreeResp>(["api", `repos/${owner}/${repo}/git/trees/${sha}?recursive=1`]);
}

function blobBySha(owner: string, repo: string, blobSha: string): string {
  const blob = ghJson<BlobResp>(["api", `repos/${owner}/${repo}/git/blobs/${blobSha}`]);
  if (blob.encoding !== "base64" || typeof blob.content !== "string") return "";
  return Buffer.from(blob.content.replace(/\n/g, ""), "base64").toString("utf8");
}

function parseSource(raw: string): ParsedSource {
  const m = /^(skills\.sh:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+?))?(?:@([0-9a-f]{40}))?$/.exec(raw.trim());
  if (!m) throw new EfkError("USAGE", "invalid skill source", "Use owner/repo[/dir][@sha] or skills.sh:owner/repo/skill[@sha].");
  const skillSh = Boolean(m[1]);
  const owner = m[2]!;
  const repo = m[3]!;
  const dir = (m[4] ?? "").replace(/^\/+|\/+$/g, "");
  if (skillSh && dir === "") throw new EfkError("USAGE", "skills.sh source must include a skill id", "Use skills.sh:owner/repo/<skill>[@sha].");
  return {
    owner,
    repo,
    dir,
    sha: m[5] ?? null,
    rootOnly: !skillSh && dir === "",
    source: raw.trim(),
    skillShName: skillSh ? dir : null,
  };
}

function filesForDir(tree: TreeResp, dir: string, rootOnly: boolean): TreeEntry[] {
  if (tree.truncated) throw new EfkError("SKILL_REJECTED", "Repository tree is too large to inspect safely.", "Pick a smaller skill directory.");
  if (rootOnly) {
    return tree.tree.filter((e) => e.type === "blob" && e.path === "SKILL.md");
  }
  const prefix = `${dir}/`;
  return tree.tree.filter((e) => e.type === "blob" && e.path.startsWith(prefix));
}

function relPath(entryPath: string, dir: string, rootOnly: boolean): string {
  if (rootOnly) return entryPath;
  return entryPath.slice(`${dir}/`.length);
}

function ensureCandidateShape(entries: TreeEntry[], rootOnly: boolean): boolean {
  if (entries.length === 0) return false;
  if (!rootOnly && entries.length > 10) return false;
  for (const e of entries) {
    if (e.mode === "120000") return false;
    const rel = rootOnly ? e.path : e.path.split("/").slice(1).join("/");
    if (!extAllowed(rel)) return false;
  }
  return true;
}

function loadCandidateFiles(owner: string, repo: string, dir: string, rootOnly: boolean, entries: TreeEntry[]): SkillFile[] {
  return entries.map((e) => ({
    path: relPath(e.path, dir, rootOnly),
    content: blobBySha(owner, repo, e.sha),
    mode: e.mode,
  }));
}

function renderSkillPath(owner: string, repo: string, dir: string, sha: string): string {
  return `${owner}/${repo}${dir ? `/${dir}` : ""}@${sha}`;
}

function scoreSuggestion(terms: string[], skill: { name: string; description: string }): number {
  const haystack = `${skill.name} ${skill.description}`.toLowerCase();
  return terms.reduce((n, term) => (haystack.includes(term.toLowerCase()) ? n + 1 : n), 0);
}

export function suggestSkills(ctx: Ctx, opts: { role?: string; query?: string; json?: boolean }): { suggestions: SuggestionGroup[] } | string {
  roleForSkills(ctx, opts.role);
  const queries = suggestQueries(ctx, opts.role, opts.query);

  const deduped = new Set<string>();
  const groups: SuggestionGroup[] = [];

  for (const [idx, group] of queries.entries()) {
    let hits: GhSearchHit[] = [];
    try {
      hits = ghJson<GhSearchHit[]>(["search", "code", "filename:SKILL.md", ...group.terms, "--limit", "20", "--json", "repository,path"]);
    } catch (error) {
      if (idx === 0) throw error;
      continue;
    }

    const seen = new Set<string>();
    const scored: Array<SuggestedSkill & { score: number }> = [];

    for (const hit of hits) {
      const nameWithOwner = hit.repository?.nameWithOwner;
      const skillPath = hit.path ?? "";
      if (!nameWithOwner || !skillPath.endsWith("SKILL.md")) continue;
      const [owner, repo] = nameWithOwner.split("/");
      if (!owner || !repo) continue;
      const dir = dirname(skillPath) === "." ? "" : dirname(skillPath);
      const key = `${owner}/${repo}/${dir}`;
      if (seen.has(key)) continue;
      seen.add(key);

      try {
        const repoMeta = repoInfo(owner, repo);
        const sha = defaultSha(owner, repo, repoMeta.default_branch);
        const tree = treeForSha(owner, repo, sha);
        const rootOnly = dir === "";
        const entries = filesForDir(tree, dir, rootOnly);
        if (!ensureCandidateShape(entries, rootOnly)) continue;

        const files = loadCandidateFiles(owner, repo, dir, rootOnly, entries);
        const scan = skillScan(files);
        if (!scan.ok) continue;

        const candidate: SuggestedSkill = {
          source: renderSkillPath(owner, repo, dir, sha),
          name: scan.name,
          description: scan.description,
          stars: repoMeta.stargazers_count,
          pushed_at: repoMeta.pushed_at,
          license: repoMeta.license?.spdx_id ?? "UNKNOWN",
        };
        const score = scoreSuggestion(group.terms, candidate);
        if (score === 0) continue;
        scored.push({ ...candidate, score });
      } catch {
        continue;
      }

      if (seen.size >= 10) break;
    }

    const skills = scored
      .sort((a, b) => (b.score - a.score) || (b.stars - a.stars) || b.pushed_at.localeCompare(a.pushed_at))
      .filter((s) => {
        if (deduped.has(s.source)) return false;
        deduped.add(s.source);
        return true;
      })
      .slice(0, 3)
      .map(({ score: _score, ...skill }) => skill);

    groups.push({ for: group.label, skills });
  }

  if (opts.json) return { suggestions: groups };
  return groups
    .map((group) => [
      `For: ${group.for}`,
      ...group.skills.map((s) => `${s.source}\n  ${s.name}: ${s.description}\n  stars=${s.stars} pushed_at=${s.pushed_at} license=${s.license}`),
    ].join("\n"))
    .join("\n");
}

function resolveSkillShDir(owner: string, repo: string, sha: string, skillName: string): string {
  const tree = treeForSha(owner, repo, sha);
  const matches = new Set<string>();
  for (const e of tree.tree) {
    if (e.type !== "blob" || !e.path.endsWith("/SKILL.md")) continue;
    const dir = dirname(e.path);
    if (dir.split("/").at(-1) === skillName) matches.add(dir);
  }
  if (matches.size === 0) throw new EfkError("SKILL_NOT_FOUND", `No skill named ${skillName} in ${owner}/${repo}.`, "Pick a listed skills.sh id or include a full GitHub path.");
  if (matches.size > 1) throw new EfkError("SKILL_AMBIGUOUS", `Multiple skills named ${skillName}: ${Array.from(matches).sort().join(", ")}`, "Use owner/repo/<dir> to disambiguate.");
  return Array.from(matches)[0]!;
}

function loadSourceFiles(parsed: ParsedSource): { source: string; sha: string; dir: string; files: SkillFile[]; scan: ReturnType<typeof skillScan> } {
  const meta = repoInfo(parsed.owner, parsed.repo);
  const sha = parsed.sha ?? defaultSha(parsed.owner, parsed.repo, meta.default_branch);
  const dir = parsed.skillShName ? resolveSkillShDir(parsed.owner, parsed.repo, sha, parsed.skillShName) : parsed.dir;
  const tree = treeForSha(parsed.owner, parsed.repo, sha);
  const rootOnly = parsed.rootOnly;
  const entries = filesForDir(tree, dir, rootOnly);
  if (entries.length === 0) throw new EfkError("SKILL_NOT_FOUND", "SKILL.md was not found at that path.", "Check the source path and SHA.");
  if (entries.length > 10) throw new EfkError("SKILL_REJECTED", "Skill directory has more than 10 files.", "Choose a smaller skill directory.");
  const files = loadCandidateFiles(parsed.owner, parsed.repo, dir, rootOnly, entries);
  const scan = skillScan(files);
  return { source: renderSkillPath(parsed.owner, parsed.repo, dir, sha), sha, dir, files, scan };
}

function ensureRoleIsProduce(tx: Tx, roleId: string): void {
  const role = tx.cfg.roles.find((r) => r.id === roleId);
  if (!role) throw new EfkError("ROLE_UNKNOWN", `No role ${roleId}.`, "Use `--role` with a configured role id.");
  if (role.stage !== "PRODUCE") throw new EfkError("ROLE_STAGE_INVALID", `Role ${roleId} is ${role.stage}; skills only attach to PRODUCE roles.`, "Use a PRODUCE role id.");
}

function ensureNameNotTaken(board: Board, name: string, dirSha: string): void {
  const existing = board.skills?.[name];
  if (!existing) return;
  if (existing.dir_sha256 === dirSha) return;
  if (Object.keys(existing.roles).length > 0) throw new EfkError("SKILL_NAME_TAKEN", `Skill name ${name} is already attached to roles with different content.`, "Remove it from all roles first, then add the new version.");
}

export function addSkill(ctx: Ctx, source: string, roleId: string): { ok: true; name: string; status: "pending" | "approved" } {
  roleForSkills(ctx, roleId);
  const loaded = loadSourceFiles(parseSource(source));
  if (!loaded.scan.ok) throw new EfkError("SKILL_REJECTED", loaded.scan.reasons.join("; "), "Choose a safer skill source.");

  const relFiles: Record<string, string> = loaded.scan.fileHashes;
  const dirSha = loaded.scan.dirSha;
  const name = loaded.scan.name;

  return mutate(ctx, (tx) => {
    ensureRoleIsProduce(tx, roleId);
    ensureNameNotTaken(tx.board(), name, dirSha);

    const existing = tx.board().skills?.[name];
    if (existing?.roles[roleId]) return { ok: true as const, name, status: existing.roles[roleId] };

    const storeRoot = fpath(ctx, "skills", "store", dirSha);
    for (const f of loaded.files) {
      const target = join(storeRoot, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }

    tx.emit({
      event: "skill_proposed",
      skill_name: name,
      skill_source: loaded.source,
      skill_sha: loaded.sha,
      skill_dir_sha256: dirSha,
      skill_files: relFiles,
      role: roleId,
    });
    return { ok: true as const, name, status: "pending" as const };
  });
}

export async function approveSkill(ctx: Ctx, name: string, roleId: string): Promise<{ ok: true }> {
  assertSkillApprovalAllowed();

  const pre = mutate(ctx, (tx) => {
    ensureRoleIsProduce(tx, roleId);
    const sk = tx.board().skills?.[name];
    if (!sk || sk.roles[roleId] !== "pending") throw new EfkError("INVALID_STATE", `Skill ${name} is not pending for role ${roleId}.`, "Use `efk skills list` and retry.");
    return { ok: true };
  });
  if (!pre.ok) throw new EfkError("INVALID_STATE", "Skill is not pending.", "Use `efk skills list`.");

  const challenge_sha256 = await founderChallenge(ctx, `Approve skill ${name} for role ${roleId}?`);

  return mutate(ctx, (tx) => {
    ensureRoleIsProduce(tx, roleId);
    const sk = tx.board().skills?.[name];
    if (!sk || sk.roles[roleId] !== "pending") throw new EfkError("INVALID_STATE", `Skill ${name} is no longer pending for role ${roleId}.`, "Use `efk skills list` and retry.");
    tx.emit({ event: "skill_approved", skill_name: name, role: roleId, approved_via: "tty", challenge_sha256, quote_sha256: challenge_sha256, quote: "typed terminal challenge" });
    return { ok: true as const };
  });
}

export function removeSkill(ctx: Ctx, name: string, roleId?: string): { ok: true; removed: number } {
  return mutate(ctx, (tx) => {
    const sk = tx.board().skills?.[name];
    if (!sk) return { ok: true as const, removed: 0 };
    const roles = roleId ? [roleId] : Object.keys(sk.roles);
    for (const rid of roles) {
      if (sk.roles[rid]) tx.emit({ event: "skill_removed", skill_name: name, role: rid });
    }
    return { ok: true as const, removed: roles.filter((rid) => sk.roles[rid]).length };
  });
}

export function listSkills(ctx: Ctx): { skills: Record<string, SkillBoardEntry> } {
  loadConfig(ctx);
  const board = replay(readEvents(ctx));
  return { skills: board.skills ?? {} };
}

export type SkillSnapshot = { name: string; dir_sha256: string; files: Record<string, string>; store_root: string; source: string; sha: string };

export function approvedSkillsForRole(ctx: Ctx, roleId: string): SkillSnapshot[] {
  const board = replay(readEvents(ctx));
  const entries = Object.entries(board.skills ?? {})
    .filter(([, s]) => s.roles[roleId] === "approved")
    .map(([name, s]) => ({
      name,
      dir_sha256: s.dir_sha256,
      files: s.files,
      store_root: relative(ctx.root, fpath(ctx, "skills", "store", s.dir_sha256)),
      source: s.source,
      sha: s.sha,
    }));
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}
