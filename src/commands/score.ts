import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { canonicalJson } from "../replay";
import { mutate } from "../state";
import { loadScorers, sampleRuns, type ScorePlanItem } from "../scorers";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type ScoreResult = { flagged: boolean; citation: string };

const parseIsoMs = (value: string): number => {
  const raw = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw) ? `${raw}Z` : raw;
  return Date.parse(normalized);
};

function readScoreResult(path: string): ScoreResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new EfkError("RESULT_INVALID", `${path} is not valid JSON`, "Write score.json as {\"flagged\":true|false,\"citation\":\"...\"}.");
  }
  if (!isObj(parsed)) throw new EfkError("RESULT_INVALID", "score.json must be an object", "Write score.json as {\"flagged\":true|false,\"citation\":\"...\"}.");
  if (typeof parsed.flagged !== "boolean") throw new EfkError("RESULT_INVALID", "score.json flagged must be boolean", "Write score.json as {\"flagged\":true|false,\"citation\":\"...\"}.");
  if (typeof parsed.citation !== "string") throw new EfkError("RESULT_INVALID", "score.json citation must be a string", "Write score.json as {\"flagged\":true|false,\"citation\":\"...\"}.");
  const citation = parsed.citation.trim();
  if (citation.length < 1 || citation.length > 200) throw new EfkError("RESULT_INVALID", "score.json citation must be 1..200 chars", "Use a short file:line citation.");
  return { flagged: parsed.flagged, citation };
}

function readRunArtifacts(ctx: Ctx, runId: string): string[] {
  const path = join(ctx.root, ".factory", "runs", runId, "result.json");
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isObj(parsed) || !Array.isArray(parsed.artifacts)) return [];
    return parsed.artifacts.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

export function scorePlan(ctx: Ctx, opts: { since?: string } = {}): { items: ScorePlanItem[] } {
  const sinceMs = opts.since === undefined ? undefined : parseIsoMs(opts.since);
  if (sinceMs !== undefined && Number.isNaN(sinceMs)) throw new EfkError("USAGE", "invalid --since timestamp", "Pass an ISO-8601 timestamp.");

  const items = sampleRuns(readEvents(ctx), loadScorers(ctx), (runId) => readRunArtifacts(ctx, runId), sinceMs === undefined ? {} : { sinceMs });
  return { items };
}

export function scoreRecord(ctx: Ctx, scorerId: string, runId: string, scorePath: string): { ok: true } {
  return mutate(ctx, (tx) => {
    const scorer = loadScorers(ctx).find((s) => s.id === scorerId);
    if (!scorer) throw new EfkError("SCORER_UNKNOWN", `Unknown scorer ${scorerId}.`, "Use `efk score plan` to list valid scorer ids.");

    const events = readEvents(ctx);
    if (events.some((e) => e.event === "scored" && e.run_id === runId && e.scorer_id === scorerId)) {
      throw new EfkError("SCORE_EXISTS", `Score already exists for ${scorerId}/${runId}.`);
    }

    const released = [...events].reverse().find((e) => e.event === "released" && e.run_id === runId);
    if (!released) throw new EfkError("RUN_NOT_FOUND", `Run ${runId} is not released.`);

    const result = readScoreResult(scorePath);
    const outPath = join(ctx.root, ".factory", "runs", runId, "scores", `${scorerId}.json`);
    mkdirSync(join(outPath, ".."), { recursive: true });
    writeFileSync(outPath, canonicalJson({ flagged: result.flagged, citation: result.citation }));

    tx.emit({
      event: "scored",
      plan_id: released.plan_id,
      task_id: released.task_id,
      run_id: runId,
      lineage_id: released.lineage_id,
      role: released.role,
      stage: released.stage,
      tier: released.tier,
      attempt: released.attempt,
      status: null,
      scorer_id: scorer.id,
      flagged: result.flagged,
      citation_sha256: sha256(result.citation),
    });
    return { ok: true };
  });
}
