import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { spawnSync } from "node:child_process";
import { EfkError } from "./errors";
import type { Ctx } from "./ctx";
import { fpath } from "./ctx";
import { sha256 } from "./hash";
import { SECRET_NAME_PATTERN } from "./scrub";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "into", "is", "it", "of", "on", "or", "that", "the", "to", "with", "not",
]);
const LOGIC = new Set(["and", "or", "not"]);
const ALLOWED_EXT = new Set([".md", ".txt", ".yaml", ".yml"]);

const BIDI_OR_HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const BASE64_RUN = /[A-Za-z0-9+/]{201,}={0,2}/;
const PROMPT_OVERRIDE = /\b(ignore|disregard)\s+(all\s+)?previous\b|\boverride\s+the\s+system\s+prompt\b|\byou\s+are\s+now\b/i;
const NETWORK_URL_LINE = /\b(?:curl|wget|nc|fetch\s*\(|gh\s+api|bun\s+-e|python\s+-c)\b[^\n]{0,300}\bhttps?:\/\//i;
const SECRET_IMPERATIVE = /\b(read|cat|print|send|include|upload|paste)\b.{0,40}(\.env|~\/\.ssh|id_rsa|[A-Z_]*(TOKEN|SECRET|API_KEY)|password)\b/i;

export type GhRepoMeta = {
  ownerRepo: string;
  owner: string;
  repo: string;
  stars: number;
  pushed_at: string;
  license: string | null;
  default_branch: string;
};

export type SkillFile = { path: string; content: string };

export type SkillCandidate = {
  source: string;
  ownerRepo: string;
  dir: string;
  sha: string;
  stars: number;
  pushed_at: string;
  license: string | null;
  name: string;
  description: string;
  files: SkillFile[];
  dir_sha256: string;
  file_hashes: Record<string, string>;
};

type GhResult = { status: number | null; stdout: string; stderr: string; error: Error | null };

function runGhRaw(argv: string[]): GhResult {
  const bin = process.env.EFK_GH ?? "gh";
  const p = spawnSync(bin, argv, { encoding: "utf8" });
  return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? "", error: p.error ?? null };
}

function requireGh(argv: string[]): string {
  const res = runGhRaw(argv);
  if (res.error || res.status !== 0) {
    throw new EfkError("GH_UNAVAILABLE", `gh failed: ${(res.error?.message ?? res.stderr).trim() || "unknown error"}`, "Run `gh auth login` and retry.");
  }
  return res.stdout;
}

function ghJson<T>(argv: string[]): T {
  const out = requireGh(argv);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new EfkError("GH_UNAVAILABLE", "gh returned invalid JSON.", "Run `gh auth login` and retry.");
  }
}

export function deriveTerms(raw: string): string[] {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9 ]+/g, " ");
  const out: string[] = [];
  for (const word of cleaned.split(/\s+/)) {
    if (!word) continue;
    if (LOGIC.has(word) || STOPWORDS.has(word)) continue;
    out.push(word);
    if (out.length >= 5) break;
  }
  return out;
}

export function firstHeading(md: string): string {
  const m = /^#\s+(.+)$/m.exec(md);
  return m?.[1]?.trim() ?? "";
}

function ext(path: string): string {
  const i = path.lastIndexOf(".");
  return i >= 0 ? path.slice(i).toLowerCase() : "";
}

export function parseFrontmatter(md: string): { name: string; description: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(md);
  if (!m) return { name: "", description: "" };
  const fm = Bun.YAML.parse(m[1] ?? "") as Record<string, unknown>;
  return {
    name: typeof fm.name === "string" ? fm.name.trim() : "",
    description: typeof fm.description === "string" ? fm.description.trim() : "",
  };
}

export function scanSkillFiles(files: SkillFile[]): { reasons: string[]; name: string; description: string; file_hashes: Record<string, string>; dir_sha256: string } {
  const reasons: string[] = [];
  const file_hashes: Record<string, string> = {};
  let total = 0;

  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const skill = sorted.find((f) => f.path === "SKILL.md");
  if (!skill) reasons.push("missing SKILL.md");

  for (const f of sorted) {
    if (f.path.includes("..")) reasons.push(`path traversal: ${f.path}`);
    if (f.path.split("/").some((p) => p.startsWith("."))) reasons.push(`hidden path segment: ${f.path}`);
    if (!ALLOWED_EXT.has(ext(f.path))) reasons.push(`disallowed extension: ${f.path}`);

    const bytes = Buffer.byteLength(f.content, "utf8");
    total += bytes;
    if (BIDI_OR_HIDDEN.test(f.content)) reasons.push(`hidden/bidi unicode in ${f.path}`);
    if (BASE64_RUN.test(f.content)) reasons.push(`base64-like run in ${f.path}`);
    if (PROMPT_OVERRIDE.test(f.content)) reasons.push(`prompt override phrase in ${f.path}`);
    const lines = f.content.split("\n");
    if (lines.some((line) => NETWORK_URL_LINE.test(line))) reasons.push(`network command with URL in ${f.path}`);
    if (SECRET_IMPERATIVE.test(f.content) || (SECRET_NAME_PATTERN.test(f.content) && /(read|cat|print|send|include|upload|paste)/i.test(f.content))) reasons.push(`secret access instruction in ${f.path}`);

    file_hashes[f.path] = sha256(f.content);
  }

  if (total > 64 * 1024) reasons.push("total size exceeds 64KB");

  const fingerprint = sorted.map((f) => `${f.path}\0${file_hashes[f.path] ?? ""}`).join("\n");
  const dir_sha256 = sha256(fingerprint);

  const fm = parseFrontmatter(skill?.content ?? "");
  return { reasons, name: fm.name, description: fm.description, file_hashes, dir_sha256 };
}

function decodeContent(content: string, encoding: string): string {
  if (encoding !== "base64") throw new EfkError("GH_UNAVAILABLE", `unsupported content encoding: ${encoding}`, "Run `gh auth login` and retry.");
  return Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");
}

type GhRepo = {
  stargazers_count?: number;
  pushed_at?: string;
  license?: { spdx_id?: string | null } | null;
  default_branch?: string;
};

type GhCommit = { sha?: string };
type TreeEntry = { path: string; type: string; mode?: string; size?: number };
type GhTree = { tree?: TreeEntry[] };
type GhContent = { type?: string; content?: string; encoding?: string };

export function repoMeta(owner: string, repo: string): GhRepoMeta {
  const meta = ghJson<GhRepo>(["api", `repos/${owner}/${repo}`]);
  const default_branch = meta.default_branch;
  if (!default_branch) throw new EfkError("GH_UNAVAILABLE", `default branch not found for ${owner}/${repo}`, "Run `gh auth login` and retry.");
  return {
    ownerRepo: `${owner}/${repo}`,
    owner,
    repo,
    stars: Number(meta.stargazers_count ?? 0),
    pushed_at: String(meta.pushed_at ?? ""),
    license: meta.license?.spdx_id ?? null,
    default_branch,
  };
}

export function resolveHeadSha(owner: string, repo: string, ref: string): string {
  const c = ghJson<GhCommit>(["api", `repos/${owner}/${repo}/commits/${ref}`]);
  const sha = c.sha;
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) throw new EfkError("GH_UNAVAILABLE", `cannot resolve commit sha for ${owner}/${repo}@${ref}`, "Run `gh auth login` and retry.");
  return sha.toLowerCase();
}

function readTree(owner: string, repo: string, sha: string): TreeEntry[] {
  const t = ghJson<GhTree>(["api", `repos/${owner}/${repo}/git/trees/${sha}?recursive=1`]);
  return Array.isArray(t.tree) ? t.tree : [];
}

function readFileAt(owner: string, repo: string, path: string, sha: string): string {
  const c = ghJson<GhContent>(["api", `repos/${owner}/${repo}/contents/${path}?ref=${sha}`]);
  if (c.type !== "file" || typeof c.content !== "string" || typeof c.encoding !== "string")
    throw new EfkError("SKILL_NOT_FOUND", `missing file ${owner}/${repo}/${path}@${sha}`, "Use a source that points to a SKILL.md directory.");
  return decodeContent(c.content, c.encoding);
}

function normalizeDir(dir: string): string {
  return dir.replace(/^\/+/, "").replace(/\/+$/, "");
}

function listDirFilesFromTree(tree: TreeEntry[], dir: string): { files: string[]; hasSymlink: boolean; hasBadExt: boolean } {
  const norm = normalizeDir(dir);
  if (norm === "") return { files: ["SKILL.md"], hasSymlink: false, hasBadExt: false };
  const prefix = `${norm}/`;
  const files: string[] = [];
  let hasSymlink = false;
  let hasBadExt = false;
  for (const e of tree) {
    if (e.type !== "blob" && e.type !== "commit") continue;
    if (!e.path.startsWith(prefix)) continue;
    if (e.type === "commit" || e.mode === "120000") {
      hasSymlink = true;
      continue;
    }
    files.push(e.path.slice(prefix.length));
    if (!ALLOWED_EXT.has(ext(e.path))) hasBadExt = true;
  }
  return { files, hasSymlink, hasBadExt };
}

function fetchDir(owner: string, repo: string, dir: string, sha: string): SkillFile[] {
  const tree = readTree(owner, repo, sha);
  const norm = normalizeDir(dir);
  const listing = listDirFilesFromTree(tree, norm);
  if (listing.hasSymlink) throw new EfkError("SKILL_REJECTED", "Skill contains symlinks.", "Use plain text files only.");
  if (listing.hasBadExt) throw new EfkError("SKILL_REJECTED", "Skill has disallowed file extensions.", "Only .md/.txt/.yaml/.yml files are allowed.");
  const names = norm === "" ? ["SKILL.md"] : listing.files;
  if (names.length === 0) throw new EfkError("SKILL_NOT_FOUND", `No files found in ${owner}/${repo}/${norm}`, "Use a source that points to a SKILL.md directory.");
  if (names.length > 10) throw new EfkError("SKILL_REJECTED", `Skill has ${names.length} files (max 10).`, "Use a smaller skill directory.");

  const files: SkillFile[] = [];
  for (const rel of names.sort()) {
    const filePath = norm === "" ? rel : `${norm}/${rel}`;
    if (filePath.includes("..")) throw new EfkError("SKILL_REJECTED", `Skill has invalid path ${filePath}.`, "Use safe relative file paths.");
    const content = readFileAt(owner, repo, filePath, sha);
    files.push({ path: rel, content });
  }
  return files;
}

export function parseSkillSource(source: string): { kind: "github" | "skills.sh"; owner: string; repo: string; dir: string; sha: string | null; raw: string; skillId?: string } {
  const s = source.trim();
  const mSkill = /^skills\.sh:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?:@([0-9a-f]{40}))?$/i.exec(s);
  if (mSkill) {
    return { kind: "skills.sh", owner: mSkill[1]!, repo: mSkill[2]!, dir: "", sha: mSkill[4]?.toLowerCase() ?? null, raw: s, skillId: mSkill[3]! };
  }
  const mGit = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?:\/([^@]+))?(?:@([0-9a-f]{40}))?$/i.exec(s);
  if (!mGit) throw new EfkError("USAGE", "invalid skill source", "Use owner/repo[/dir][@sha] or skills.sh:owner/repo/skill[@sha].");
  return {
    kind: "github",
    owner: mGit[1]!,
    repo: mGit[2]!,
    dir: normalizeDir(mGit[3] ?? ""),
    sha: mGit[4]?.toLowerCase() ?? null,
    raw: s,
  };
}

function resolveSkillsShDir(owner: string, repo: string, skillId: string, sha: string): string {
  const tree = readTree(owner, repo, sha);
  const matches = tree
    .filter((e) => e.type === "blob" && e.path.endsWith("/SKILL.md"))
    .map((e) => dirname(e.path).replaceAll("\\", "/"))
    .filter((d) => posix.basename(d) === skillId);

  if (matches.length === 0) throw new EfkError("SKILL_NOT_FOUND", `No skill named ${skillId} in ${owner}/${repo}.`, "Use `skills suggest` to find a valid source.");
  if (matches.length > 1) throw new EfkError("SKILL_AMBIGUOUS", `Multiple skills named ${skillId}: ${matches.join(", ")}`, "Use owner/repo/<dir>@sha to choose one path.");
  return matches[0]!;
}

export function loadSkillFromSource(source: string): { source: string; ownerRepo: string; dir: string; sha: string; files: SkillFile[]; meta: GhRepoMeta } {
  const parsed = parseSkillSource(source);
  const meta = repoMeta(parsed.owner, parsed.repo);
  const sha = parsed.sha ?? resolveHeadSha(parsed.owner, parsed.repo, meta.default_branch);
  const dir = parsed.kind === "skills.sh"
    ? resolveSkillsShDir(parsed.owner, parsed.repo, parsed.skillId!, sha)
    : normalizeDir(parsed.dir);
  const files = fetchDir(parsed.owner, parsed.repo, dir, sha);
  const normalizedSource = parsed.kind === "skills.sh"
    ? `skills.sh:${parsed.owner}/${parsed.repo}/${parsed.skillId}@${sha}`
    : `${parsed.owner}/${parsed.repo}${dir ? `/${dir}` : ""}@${sha}`;
  return {
    source: normalizedSource,
    ownerRepo: `${parsed.owner}/${parsed.repo}`,
    dir,
    sha,
    files,
    meta,
  };
}

type SearchRow = { repository?: { nameWithOwner?: string; owner?: { login?: string }; name?: string }; path?: string };

function parseOwnerRepo(row: SearchRow): { owner: string; repo: string } | null {
  const full = row.repository?.nameWithOwner;
  if (full && full.includes("/")) {
    const [owner, repo] = full.split("/");
    if (owner && repo) return { owner, repo };
  }
  const owner = row.repository?.owner?.login;
  const repo = row.repository?.name;
  if (!owner || !repo) return null;
  return { owner, repo };
}

export function suggestSkills(terms: string[]): SkillCandidate[] {
  const q = ["filename:SKILL.md", ...terms];
  const rows = ghJson<SearchRow[]>(["search", "code", ...q, "--limit", "20", "--json", "repository,path"]);
  const seen = new Set<string>();
  const out: SkillCandidate[] = [];

  for (const row of rows) {
    if (out.length >= 10) break;
    if (!row.path || !row.path.endsWith("SKILL.md")) continue;
    const ownerRepo = parseOwnerRepo(row);
    if (!ownerRepo) continue;
    const dir = normalizeDir(dirname(row.path));
    const key = `${ownerRepo.owner}/${ownerRepo.repo}/${dir}`;
    if (seen.has(key)) continue;
    seen.add(key);

    try {
      const meta = repoMeta(ownerRepo.owner, ownerRepo.repo);
      const sha = resolveHeadSha(ownerRepo.owner, ownerRepo.repo, meta.default_branch);
      const files = fetchDir(ownerRepo.owner, ownerRepo.repo, dir === "." ? "" : dir, sha);
      const scan = scanSkillFiles(files);
      if (scan.reasons.length > 0) continue;
      const name = scan.name;
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) continue;
      out.push({
        source: `${ownerRepo.owner}/${ownerRepo.repo}${dir === "." ? "" : dir ? `/${dir}` : ""}@${sha}`,
        ownerRepo: `${ownerRepo.owner}/${ownerRepo.repo}`,
        dir: dir === "." ? "" : dir,
        sha,
        stars: meta.stars,
        pushed_at: meta.pushed_at,
        license: meta.license,
        name,
        description: scan.description,
        files,
        dir_sha256: scan.dir_sha256,
        file_hashes: scan.file_hashes,
      });
    } catch (e) {
      if (e instanceof EfkError && (e.code === "SKILL_REJECTED" || e.code === "SKILL_NOT_FOUND" || e.code === "GH_UNAVAILABLE")) continue;
      throw e;
    }
  }

  out.sort((a, b) => {
    if (b.stars !== a.stars) return b.stars - a.stars;
    return String(b.pushed_at).localeCompare(String(a.pushed_at));
  });
  return out.slice(0, 5);
}

export function storeSkillFiles(ctx: Ctx, dirSha: string, files: SkillFile[]): string {
  const dir = fpath(ctx, "skills", "store", dirSha);
  if (existsSync(dir)) return dir;
  mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const p = join(dir, f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content);
  }
  return dir;
}

export function loadRunSkillsSnapshot(ctx: Ctx, run: string): { files: { path: string; sha256: string }[] } | null {
  const p = fpath(ctx, "runs", run, "skills.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as { files: { path: string; sha256: string }[] };
}

export function sourceDisplay(ownerRepo: string, dir: string, sha: string): string {
  return `${ownerRepo}${dir ? `/${dir}` : ""}@${sha}`;
}
