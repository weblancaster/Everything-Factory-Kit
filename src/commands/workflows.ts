import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { EfkError } from "../errors";
import { readEvents } from "../events";
import { sha256 } from "../hash";
import { replay } from "../replay";
import { mutate } from "../state";
import { assertConfirm, assertRolePromptApprovalAllowed, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { workflowConfirm } from "./pending";
import { loadConfig } from "../config";

function readWorkflowBody(ctx: Ctx, workflowId: string): string {
  const p = fpath(ctx, "workflows", `${workflowId}.md`);
  if (!existsSync(p)) {
    throw new EfkError("USAGE", `Workflow ${workflowId} not found in .factory/workflows/.`, "Run `efk import-workflows` first.");
  }
  return readFileSync(p, "utf8");
}

function escapeLine(line: string): string {
  return line.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|[\x00-\x1F\x7F]/g, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x0d || code === 0x09) return ch;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function escapePrompt(text: string): string {
  return text.split("\n").map(escapeLine).join("\n");
}

function unifiedDiff(workflowId: string, approved: string, current: string): string {
  const dir = mkdtempSync(join(tmpdir(), "efk-workflow-diff-"));
  const left = join(dir, "approved.txt");
  const right = join(dir, "current.txt");
  writeFileSync(left, escapePrompt(approved));
  writeFileSync(right, escapePrompt(current));
  const out = spawnSync("git", ["diff", "--no-index", "--unified=3", "--", left, right], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  if (out.status === 0) return "";
  const text = out.stdout || "";
  const lines = text.split("\n");
  const first = lines.findIndex((l) => l.startsWith("--- "));
  if (first >= 0) {
    const sliced = lines.slice(first);
    if (sliced[0]?.startsWith("--- ")) sliced[0] = `--- approved/${workflowId}.md`;
    const second = sliced.findIndex((l) => l.startsWith("+++ "));
    if (second >= 0) sliced[second] = `+++ current/${workflowId}.md`;
    return `${sliced.join("\n").trimEnd()}\n`;
  }
  return text;
}

export function workflowsDiff(ctx: Ctx, workflowId: string): string {
  loadConfig(ctx);
  const board = replay(readEvents(ctx));
  const approved = board.workflows[workflowId]?.approved_body ?? "";
  const hasApproval = Boolean(board.workflows[workflowId]?.approved_sha256);
  const current = readWorkflowBody(ctx, workflowId);
  const prefix = hasApproval ? "" : "(no approved version yet — whole workflow shown)\n";
  return `${prefix}${unifiedDiff(workflowId, approved, current)}`;
}

export type WorkflowApproveOpts = { byChat?: boolean; quote?: string; confirm?: string };

export async function workflowsApprove(ctx: Ctx, workflowId: string, opts: WorkflowApproveOpts = {}): Promise<{ ok: true }> {
  const byChat = opts.byChat ?? false;
  const cfg = loadConfig(ctx);
  if (byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
  } else {
    assertRolePromptApprovalAllowed();
  }

  // Ensure file exists
  readWorkflowBody(ctx, workflowId);

  const what = `Workflow ${workflowId}`;
  const confirmOpts = { byChat, confirm: opts.confirm };
  const question = `Approve workflow ${workflowId}?`;

  let proof: ApprovalProof;
  if (byChat) {
    proof = await humanApprovalProof(ctx, cfg, question, { byChat: true, quote: opts.quote });
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
  } else {
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
    const challenge_sha256 = await humanChallenge(ctx, question);
    proof = { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
  }

  return mutate(ctx, (tx) => {
    assertConfirm(confirmOpts, workflowConfirm(ctx, workflowId), what);
    const body = readWorkflowBody(ctx, workflowId);
    tx.emit({
      event: "workflow_approved",
      workflow_id: workflowId,
      workflow_sha256: sha256(body),
      workflow_body: body,
      prompt_body: body,
      approved_via: proof.approved_via,
      quote: proof.quote,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
    });
    return { ok: true as const };
  });
}

const STOPWORDS = new Set([
  "a", "an", "the", "to", "for", "of", "in", "on", "at", "with", "from", "by",
  "and", "or", "not", "is", "are", "be", "as", "it", "this", "that", "we", "you", "your", "our",
]);

export function normalizeStep(step: string): Set<string> {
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

export type WorkflowFlags = WorkflowApproveOpts & { json?: boolean };

export async function workflows(ctx: Ctx, args: string[], flags: WorkflowFlags = {}): Promise<unknown> {
  const [sub, targetId] = args;
  switch (sub) {
    case "approve":
      if (!targetId) throw new EfkError("USAGE", "usage: efk workflows approve <id>", "Run `efk --help`.");
      return workflowsApprove(ctx, targetId, flags);
    case "diff":
      if (!targetId) throw new EfkError("USAGE", "usage: efk workflows diff <id>", "Run `efk --help`.");
      return workflowsDiff(ctx, targetId);
    case "gaps": {
      const reports = computeWorkflowGaps(ctx, targetId);
      if (flags.json) {
        return targetId && reports.length === 1 ? reports[0] : reports;
      }
      return formatGapsText(reports);
    }
    default:
      throw new EfkError("USAGE", "usage: efk workflows approve|diff|gaps [<id>]", "Run `efk --help`.");
  }
}
