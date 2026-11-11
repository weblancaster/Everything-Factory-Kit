import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig, type ResolvedPlanReviewLens } from "../config";
import { readEvents } from "../events";
import { replay } from "../replay";
import { filterEnv, interpolate, runWorker } from "../spawn";
import { modelFamily } from "./doctor";
import { mutate } from "../state";
import { planReviewEnvRole } from "../plan-review-role";

type ReviewCriterion = { id: string; score: 0 | 1; citation: string };
type ReviewFinding = { severity: "blocker" | "note"; text: string };
type ReviewFile = { criteria: ReviewCriterion[]; findings: ReviewFinding[] };

const abs = (ctx: Ctx, ...parts: string[]): string => resolve(join(fpath(ctx, ...parts)));

function parseReviewFile(path: string): ReviewFile | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { criteria?: unknown; findings?: unknown };
    if (!Array.isArray(raw.criteria) || !Array.isArray(raw.findings)) return null;
    const criteria = raw.criteria
      .filter((r): r is { id: string; score: 0 | 1; citation: string } =>
        typeof (r as { id?: unknown }).id === "string" &&
        (((r as { score?: unknown }).score === 0) || ((r as { score?: unknown }).score === 1)) &&
        typeof (r as { citation?: unknown }).citation === "string")
      .map((r) => ({ id: r.id, score: r.score, citation: r.citation }));
    const findings = raw.findings
      .filter((r): r is { severity: "blocker" | "note"; text: string } =>
        (((r as { severity?: unknown }).severity === "blocker") || ((r as { severity?: unknown }).severity === "note")) &&
        typeof (r as { text?: unknown }).text === "string")
      .map((r) => ({ severity: r.severity, text: r.text }));
    if (criteria.length !== raw.criteria.length || findings.length !== raw.findings.length) return null;
    return { criteria, findings };
  } catch {
    return null;
  }
}

function findAuthorModel(ctx: Ctx, planId: string): string | null {
  const latest = readEvents(ctx)
    .filter((e) => (e.event === "plan_added" || e.event === "plan_revised") && e.plan_id === planId)
    .at(-1);
  if (!latest) return null;
  return latest.author_model ?? latest.model ?? null;
}

export function countPlanReviewFailRounds(ctx: Ctx, planId: string): number {
  return readEvents(ctx).filter((e) =>
    e.event === "plan_reviewed" &&
    e.plan_id === planId &&
    e.review_verdict === "fail" &&
    !e.error_code,
  ).length;
}

export function planReviewRoundsCapped(ctx: Ctx, planId: string): { capped: boolean; count: number; max: number | null } {
  const cfg = loadConfig(ctx);
  const max = cfg.plan_review?.max_rounds ?? null;
  const count = countPlanReviewFailRounds(ctx, planId);
  return { capped: max !== null ? count >= max : false, count, max };
}

function renderRubric(lenses: ResolvedPlanReviewLens[]): { rubricText: string; requiredIds: string[] } {
  const prefix = lenses.length > 1;
  const entries = lenses.flatMap((lens) => lens.criteria.map((c) => ({
    id: prefix ? `${lens.id}/${c.id}` : c.id,
    criterion: c.criterion,
  })));
  return {
    rubricText: entries.map((r) => `- ${r.id}: ${r.criterion}`).join("\n"),
    requiredIds: entries.map((r) => r.id),
  };
}

export async function planReview(ctx: Ctx, planId: string, opts: { allowUnknownAuthor?: boolean } = {}): Promise<{
  plan_id: string;
  plan_sha256: string;
  verdict: "pass" | "fail";
  reviewer_model: string | null;
  blockers: number;
  notes: number;
  review_path: string;
  capsule: string;
  findings: ReviewFinding[];
  error_code?: "REVIEW_INVALID" | "REVIEW_TIMEOUT";
}> {
  const cfg = loadConfig(ctx);
  const gate = cfg.plan_review;
  if (!gate) throw new EfkError("CONFIG_INVALID", "plan_review is not configured in efk.yaml.", "Set plan_review in efk.yaml or skip `efk plan review`.");
  const adapter = cfg.adapters[gate.adapter];
  if (!adapter || adapter.mode !== "run" || !adapter.worker_cmd)
    throw new EfkError("CONFIG_INVALID", `plan_review.adapter ${gate.adapter} must point to a run adapter with worker_cmd.`, "Fix plan_review in efk.yaml.");

  const board = replay(readEvents(ctx));
  const plan = board.plans[planId];
  if (!plan?.plan_body || !plan.latest_sha256) throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");

  const roundCount = countPlanReviewFailRounds(ctx, planId);
  if (typeof gate.max_rounds === "number" && roundCount >= gate.max_rounds) {
    throw new EfkError(
      "PLAN_REVIEW_ROUNDS_EXCEEDED",
      `Plan ${planId} reached plan_review.max_rounds (${gate.max_rounds}).`,
      `Run \`efk reject ${planId}\`, or raise plan_review.max_rounds, then retry.`,
    );
  }

  const reviewerModel = adapter.model ?? null;
  const authorModel = findAuthorModel(ctx, planId);
  const allowUnknownAuthor = opts.allowUnknownAuthor === true;
  if (!authorModel || !reviewerModel) {
    if (!allowUnknownAuthor) {
      throw new EfkError("PLAN_REVIEW_NOT_INDEPENDENT", "author/reviewer model is unknown; cannot prove independence.", "Set known models for both sides, or rerun with --allow-unknown-author.");
    }
  } else if (modelFamily(authorModel) === modelFamily(reviewerModel)) {
    throw new EfkError("PLAN_REVIEW_NOT_INDEPENDENT", `author (${authorModel}) and reviewer (${reviewerModel}) are in the same model family.`, "Choose a reviewer adapter with a different model family.");
  }

  const lenses = cfg.plan_review_resolved?.lenses ?? [];
  const { rubricText, requiredIds } = renderRubric(lenses);

  const sha8 = plan.latest_sha256.slice(0, 8);
  const reviewDir = abs(ctx, "plan-reviews", planId, sha8);
  mkdirSync(reviewDir, { recursive: true });
  const reviewPath = join(reviewDir, "plan-review.json");
  const capsulePath = join(reviewDir, "capsule.md");
  const factoryMd = existsSync(join(ctx.root, "FACTORY.md")) ? readFileSync(join(ctx.root, "FACTORY.md"), "utf8") : "";
  const planRole = cfg.roles.find((r) => r.stage === "PLAN");
  const adapterRole = planReviewEnvRole(cfg);
  const roleBody = planRole ? (existsSync(fpath(ctx, "roles", `${planRole.id}.md`)) ? readFileSync(fpath(ctx, "roles", `${planRole.id}.md`), "utf8") : "") : "";
  writeFileSync(capsulePath, `# Plan review: ${planId} @ ${sha8}\n\nReview this plan against the configured rubric lenses.\n\nWrite ${reviewPath} as:\n{"criteria":[{"id","score":0|1,"citation"}],"findings":[{"severity":"blocker"|"note","text"}]}\n\n## Plan body\n\n${plan.plan_body}\n\n## Plan review rubric\n\n${rubricText}\n\n## PLAN role body\n\n${roleBody}\n\n## FACTORY.md\n\n${factoryMd}\n`);

  const cmd = interpolate(adapter.worker_cmd, {
    capsule_path: capsulePath,
    run_dir: reviewDir,
    artifacts_dir: reviewDir,
    root: resolve(ctx.root),
    model: adapter.model ?? "",
  });
  const env = filterEnv(process.env, adapterRole?.env_allow ?? [], {
    EFK_SESSION: `plan-review-${planId}-${sha8}`,
    EFK_PLAN_ID: planId,
    EFK_PLAN_SHA256: plan.latest_sha256,
  });

  const worker = await runWorker({
    cmd,
    cwd: ctx.root,
    env,
    timeoutMs: cfg.budgets.wall_sec * 1000,
    graceMs: ctx.graceMs,
    logPath: join(reviewDir, "worker.log"),
  });

  let parsed = parseReviewFile(reviewPath);
  let error_code: "REVIEW_INVALID" | "REVIEW_TIMEOUT" | undefined;
  if (worker.timedOut) error_code = "REVIEW_TIMEOUT";
  else if (worker.code !== 0 || !parsed) error_code = "REVIEW_INVALID";
  if (!parsed) parsed = { criteria: [], findings: [{ severity: "blocker", text: "review output missing or malformed" }] };

  const blockers = parsed.findings.filter((f) => f.severity === "blocker").length;
  const notes = parsed.findings.filter((f) => f.severity === "note").length;
  const passRubric = requiredIds.every((id) => parsed!.criteria.some((c) => c.id === id && c.score === 1 && c.citation.trim() !== ""));
  const verdict: "pass" | "fail" = !error_code && passRubric && blockers === 0 ? "pass" : "fail";

  mutate({ ...ctx, model: reviewerModel, harness: gate.adapter }, (tx) => {
    tx.emit({
      event: "plan_reviewed",
      plan_id: planId,
      plan_sha256: plan.latest_sha256,
      reviewed_sha256: plan.latest_sha256,
      review_verdict: verdict,
      reviewer_model: reviewerModel,
      blocker_count: blockers,
      note_count: notes,
      ...(allowUnknownAuthor ? { allow_unknown_author: true } : {}),
      ...(error_code ? { error_code } : {}),
    });
  });

  return {
    plan_id: planId,
    plan_sha256: plan.latest_sha256,
    verdict,
    reviewer_model: reviewerModel,
    blockers,
    notes,
    review_path: reviewPath,
    capsule: capsulePath,
    findings: parsed.findings,
    ...(error_code ? { error_code } : {}),
  };
}
