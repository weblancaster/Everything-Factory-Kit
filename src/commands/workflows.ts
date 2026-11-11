import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";

const STOPWORDS = new Set([
  "a", "an", "the", "to", "for", "of", "in", "on", "at", "with", "from", "by",
  "and", "or", "not", "is", "are", "be", "as", "it", "this", "that", "we", "you", "your", "our",
]);

export function normalizeStep(step: string): Set<string> {
  // Lowercase, strip punctuation, collapse spaces, drop words in a fixed stopword list
  const cleaned = step.toLowerCase().replace(/[^a-z0-9\s]+/g, " ");
  const words = cleaned.split(/\s+/).map((w) => w.trim()).filter((w) => w !== "" && !STOPWORDS.has(w));
  return new Set(words);
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  let intersection = 0;
  for (const word of a) {
    if (b.has(word)) intersection++;
  }
  const union = a.size + b.size - intersection;
  if (union === 0) return 0;
  return intersection / union;
}

export type WorkflowGapReport =
  | { id: string; observed: false }
  | { id: string; only_stated: string[]; only_observed: string[]; order_differs: boolean };

function parseStepsFromSection(lines: string[], header: string): string[] | undefined {
  const idx = lines.findIndex((l) => l === `${header}:`);
  if (idx < 0) return undefined;
  const steps: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (!l) continue;
    if (/^[A-Za-z].*:\s*/.test(l)) break;
    const m = /^\d+\.\s+(.+)$/.exec(l);
    if (m) steps.push(m[1]!);
  }
  return steps;
}

export function compareWorkflowSteps(id: string, statedSteps: string[], observedSteps?: string[]): WorkflowGapReport {
  if (!observedSteps) {
    return { id, observed: false };
  }

  const statedNorm = statedSteps.map((s) => normalizeStep(s));
  const observedNorm = observedSteps.map((s) => normalizeStep(s));

  const matchedObservedIndices = new Set<number>();
  const pairs: Array<{ statedIdx: number; observedIdx: number }> = [];

  // Match greedily: each stated step pairs with the first unmatched observed step at or above 0.6
  for (let sIdx = 0; sIdx < statedSteps.length; sIdx++) {
    const sWords = statedNorm[sIdx]!;
    for (let oIdx = 0; oIdx < observedSteps.length; oIdx++) {
      if (matchedObservedIndices.has(oIdx)) continue;
      const sim = jaccardSimilarity(sWords, observedNorm[oIdx]!);
      if (sim >= 0.6) {
        matchedObservedIndices.add(oIdx);
        pairs.push({ statedIdx: sIdx, observedIdx: oIdx });
        break;
      }
    }
  }

  const matchedStatedIndices = new Set(pairs.map((p) => p.statedIdx));

  const only_stated: string[] = [];
  for (let i = 0; i < statedSteps.length; i++) {
    if (!matchedStatedIndices.has(i)) {
      only_stated.push(statedSteps[i]!);
    }
  }

  const only_observed: string[] = [];
  for (let j = 0; j < observedSteps.length; j++) {
    if (!matchedObservedIndices.has(j)) {
      only_observed.push(observedSteps[j]!);
    }
  }

  // order_differs is true when the matched pairs are not in the same relative order in both lists
  // Since pairs are collected in increasing statedIdx order, we check if observedIdx are strictly non-decreasing (increasing)
  let order_differs = false;
  for (let i = 1; i < pairs.length; i++) {
    if (pairs[i]!.observedIdx < pairs[i - 1]!.observedIdx) {
      order_differs = true;
      break;
    }
  }

  return {
    id,
    only_stated,
    only_observed,
    order_differs,
  };
}

export function computeWorkflowGaps(ctx: Ctx, targetId?: string): WorkflowGapReport[] {
  loadConfig(ctx);
  const dir = fpath(ctx, "workflows");
  if (!existsSync(dir)) {
    if (targetId) {
      throw new EfkError("USAGE", `Workflow ${targetId} not found.`, "Run `efk import-workflows` first.");
    }
    return [];
  }

  if (targetId) {
    const path = join(dir, `${targetId}.md`);
    if (!existsSync(path)) {
      throw new EfkError("USAGE", `Workflow ${targetId} not found in .factory/workflows/.`, "Run `efk import-workflows` first.");
    }
    const content = readFileSync(path, "utf8");
    const lines = content.split("\n").map((l) => l.trimEnd());
    const stated = parseStepsFromSection(lines, "Steps") ?? [];
    const observed = parseStepsFromSection(lines, "Observed steps");
    return [compareWorkflowSteps(targetId, stated, observed)];
  }

  const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  const reports: WorkflowGapReport[] = [];
  for (const f of files) {
    const id = f.slice(0, -3);
    const content = readFileSync(join(dir, f), "utf8");
    const lines = content.split("\n").map((l) => l.trimEnd());
    const stated = parseStepsFromSection(lines, "Steps") ?? [];
    const observed = parseStepsFromSection(lines, "Observed steps");
    reports.push(compareWorkflowSteps(id, stated, observed));
  }
  return reports;
}

export async function workflows(ctx: Ctx, args: string[], flags: { json?: boolean }): Promise<unknown> {
  const [sub, targetId] = args;
  switch (sub) {
    case "gaps": {
      const reports = computeWorkflowGaps(ctx, targetId);
      if (flags.json) {
        return targetId && reports.length === 1 ? reports[0] : reports;
      }
      return formatGapsText(reports);
    }
    default:
      throw new EfkError("USAGE", "usage: efk workflows gaps [<id>] [--json]", "Run `efk --help`.");
  }
}

function formatGapsText(reports: WorkflowGapReport[]): string {
  if (reports.length === 0) return "No workflows found.\n";
  const lines: string[] = [];
  for (const r of reports) {
    if (!("only_stated" in r)) {
      lines.push(`${r.id}: no observed steps`);
      continue;
    }
    lines.push(`${r.id}:`);
    lines.push(`  order_differs: ${r.order_differs}`);
    lines.push(`  only_stated: ${r.only_stated.length === 0 ? "none" : r.only_stated.join("; ")}`);
    lines.push(`  only_observed: ${r.only_observed.length === 0 ? "none" : r.only_observed.join("; ")}`);
  }
  return lines.join("\n") + "\n";
}
