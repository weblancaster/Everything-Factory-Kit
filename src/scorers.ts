import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Ctx } from "./ctx";
import { EfkError } from "./errors";
import { sha256 } from "./hash";
import type { Envelope } from "./events";

export type ScorerAppliesTo = { roles?: string[]; artifacts?: string[] };

export type Scorer = {
  id: string;
  rubricPath: string;
  applies_to: ScorerAppliesTo;
  sample_rate: number;
  scale: "binary";
  body: string;
  resultPathFor: (runId: string) => string;
};

export type ScorePlanItem = {
  scorer_id: string;
  run_id: string;
  rubric_path: string;
  result_path: string;
  artifacts: string[];
};

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function invalid(path: string, why: string): never {
  throw new EfkError("SCORER_INVALID", `${path}: ${why}`);
}

function parseFrontmatter(path: string, md: string): { meta: Record<string, unknown>; body: string } {
  if (!md.startsWith("---\n")) invalid(path, "missing YAML front-matter");
  const end = md.indexOf("\n---\n", 4);
  if (end < 0) invalid(path, "missing closing front-matter fence");

  let raw: unknown;
  try {
    raw = Bun.YAML.parse(md.slice(4, end));
  } catch {
    invalid(path, "invalid YAML front-matter");
  }
  if (!isObj(raw)) invalid(path, "front-matter must be a YAML object");

  const body = md.slice(end + "\n---\n".length).trim();
  return { meta: raw, body };
}

function parseScorer(path: string, md: string): Scorer {
  const stem = basename(path, ".md");
  const { meta, body } = parseFrontmatter(path, md);

  if (typeof meta.id !== "string" || !ID_RE.test(meta.id)) invalid(path, "id must be kebab-case");
  if (meta.id !== stem) invalid(path, "id must equal filename stem");

  if (typeof meta.sample_rate !== "number" || !(meta.sample_rate > 0 && meta.sample_rate <= 1)) {
    invalid(path, "sample_rate must be > 0 and <= 1");
  }

  if (meta.scale !== "binary") invalid(path, "scale must be binary");

  const appliesRaw = meta.applies_to ?? {};
  if (!isObj(appliesRaw)) invalid(path, "applies_to must be an object");

  const rolesRaw = appliesRaw.roles;
  const artifactsRaw = appliesRaw.artifacts;

  if (rolesRaw !== undefined && (!Array.isArray(rolesRaw) || !rolesRaw.every((v) => typeof v === "string"))) {
    invalid(path, "applies_to.roles must be a string[]");
  }
  if (artifactsRaw !== undefined && (!Array.isArray(artifactsRaw) || !artifactsRaw.every((v) => typeof v === "string"))) {
    invalid(path, "applies_to.artifacts must be a string[]");
  }

  const rubricPath = `factory/scorers/${stem}.md`;
  return {
    id: meta.id,
    rubricPath,
    applies_to: {
      ...(Array.isArray(rolesRaw) ? { roles: rolesRaw as string[] } : {}),
      ...(Array.isArray(artifactsRaw) ? { artifacts: artifactsRaw as string[] } : {}),
    },
    sample_rate: meta.sample_rate,
    scale: "binary",
    body,
    resultPathFor: (runId: string) => `.factory/runs/${runId}/scores/${stem}.json`,
  };
}

export function loadScorers(ctx: Ctx): Scorer[] {
  const dir = join(ctx.root, "factory", "scorers");
  if (!existsSync(dir)) return [];

  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const full = join(dir, name);
      return parseScorer(name, readFileSync(full, "utf8"));
    });
}

function isReleased(e: Envelope): e is Envelope & { run_id: string } {
  return e.event === "released" && typeof e.run_id === "string" && e.run_id !== "";
}

function isScored(e: Envelope): e is Envelope & { run_id: string; scorer_id: string } {
  return e.event === "scored" && typeof e.run_id === "string" && typeof e.scorer_id === "string";
}

function sampled(runId: string, scorerId: string, sampleRate: number): boolean {
  const n = Number.parseInt(sha256(`${runId}:${scorerId}`).slice(0, 8), 16);
  return n % 1000 < Math.round(sampleRate * 1000);
}

function matchesArtifacts(patterns: readonly string[], artifacts: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    if (artifacts.some((a) => glob.match(a))) return true;
  }
  return false;
}

export function sampleRuns(
  events: readonly Envelope[],
  scorers: readonly Scorer[],
  artifactsForRun: (runId: string) => string[],
  opts: { sinceMs?: number } = {},
): ScorePlanItem[] {
  const done = new Set(events.filter(isScored).map((e) => `${e.scorer_id}\u0000${e.run_id}`));
  const released = events.filter(isReleased);
  const out: ScorePlanItem[] = [];

  for (const scorer of scorers) {
    const roleFilter = scorer.applies_to.roles ?? [];
    const artifactFilter = scorer.applies_to.artifacts ?? [];

    for (const e of released) {
      const tsMs = Date.parse(e.ts);
      if (opts.sinceMs !== undefined && !Number.isNaN(tsMs) && tsMs < opts.sinceMs) continue;

      if (!sampled(e.run_id, scorer.id, scorer.sample_rate)) continue;
      if (done.has(`${scorer.id}\u0000${e.run_id}`)) continue;
      if (roleFilter.length > 0 && (e.role === null || !roleFilter.includes(e.role))) continue;

      const artifacts = artifactsForRun(e.run_id);
      if (!matchesArtifacts(artifactFilter, artifacts)) continue;

      out.push({
        scorer_id: scorer.id,
        run_id: e.run_id,
        rubric_path: scorer.rubricPath,
        result_path: scorer.resultPathFor(e.run_id),
        artifacts,
      });
    }
  }

  return out.sort((a, b) => a.scorer_id.localeCompare(b.scorer_id) || a.run_id.localeCompare(b.run_id));
}
