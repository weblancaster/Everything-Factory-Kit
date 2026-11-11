import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { replay } from "../replay";
import { filterEnv, interpolate, runWorker } from "../spawn";
import { modelFamily } from "./doctor";
import { mutate } from "../state";
import { planReviewEnvRole } from "../plan-review-role";

const PLAN_REVIEW_RUBRIC = [
  { id: "PR-1", criterion: "scope is stated with IN and OUT" },
  { id: "PR-2", criterion: "every acceptance criterion is checkable from a diff, a named test or file:line" },
  { id: "PR-3", criterion: "the blast radius covers every file the scope implies" },
  { id: "PR-4", criterion: "one task per sequenced task, and the PR base and prerequisites are stated" },
  { id: "PR-5", criterion: "the plan matches the current code (cites paths that exist, does not duplicate shipped behaviour)" },
  { id: "PR-6", criterion: "no secrets or out-of-scope work" },
  {
    id: "PR-7",
    criterion:
      "each acceptance criterion names one checkable behaviour or lists its sub-cases explicitly, and none requires evidence that only exists after the verifier runs (for example efk's own L1 check output)",
  },
] as const;

type ReviewCriterion = { id: string; score: 0 | 1; citation: string };
type ReviewFinding = { id: string; severity: "blocker" | "note"; text: string };
type PriorFinding = { id: string | null; severity: "blocker" | "note"; text: string };
type ReviewResponse = { id: string; action: "FIX" | "CONTEST"; note: string; citation?: string };
type StoredResponses = { prior_review_sha256: string; responses: ReviewResponse[] };
type ReviewFile = { criteria: ReviewCriterion[]; findings: ReviewFinding[] };

const abs = (ctx: Ctx, ...parts: string[]): string => resolve(join(fpath(ctx, ...parts)));
const findingId = /^F-[1-9][0-9]*$/;
const sha256Hex = /^[0-9a-f]{64}$/;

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
      .filter((r): r is { id: string; severity: "blocker" | "note"; text: string } =>
        typeof (r as { id?: unknown }).id === "string" &&
        (((r as { severity?: unknown }).severity === "blocker") || ((r as { severity?: unknown }).severity === "note")) &&
        typeof (r as { text?: unknown }).text === "string")
      .map((r) => ({ id: r.id, severity: r.severity, text: r.text }));
    if (criteria.length !== raw.criteria.length || findings.length !== raw.findings.length) return null;
    if (findings.some((f) => !findingId.test(f.id))) return null;
    const ids = findings.map((f) => f.id);
    if (new Set(ids).size !== ids.length) return null;
    return { criteria, findings };
  } catch {
    return null;
  }
}

export function readPriorFindings(path: string): PriorFinding[] | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { findings?: unknown };
    if (!Array.isArray(raw.findings)) return null;
    const findings = raw.findings
      .filter((r): r is { id?: string; severity: "blocker" | "note"; text: string } =>
        ((typeof (r as { id?: unknown }).id === "string") || !((r as { id?: unknown }).id)) &&
        (((r as { severity?: unknown }).severity === "blocker") || ((r as { severity?: unknown }).severity === "note")) &&
        typeof (r as { text?: unknown }).text === "string")
      .map((r) => ({ id: typeof r.id === "string" ? r.id : null, severity: r.severity, text: r.text }));
    if (findings.length !== raw.findings.length) return null;
    return findings;
  } catch {
    return null;
  }
}

function readStoredResponses(path: string): StoredResponses | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { prior_review_sha256?: unknown; responses?: unknown };
    if (typeof raw.prior_review_sha256 !== "string" || !sha256Hex.test(raw.prior_review_sha256)) return null;
    if (!Array.isArray(raw.responses)) return null;
    const responses = raw.responses
      .filter((r): r is ReviewResponse =>
        typeof (r as { id?: unknown }).id === "string" &&
        (((r as { action?: unknown }).action === "FIX") || ((r as { action?: unknown }).action === "CONTEST")) &&
        typeof (r as { note?: unknown }).note === "string" &&
        ((r as { citation?: unknown }).citation === undefined || typeof (r as { citation?: unknown }).citation === "string"))
      .map((r) => ({ id: r.id, action: r.action, note: r.note, ...(r.citation === undefined ? {} : { citation: r.citation }) }));
    if (responses.length !== raw.responses.length) return null;
    return { prior_review_sha256: raw.prior_review_sha256, responses };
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

function priorSection(ctx: Ctx, planId: string, planSha256: string): string {
  const events = readEvents(ctx);
  const priorReview = events
    .filter((e) => e.event === "plan_reviewed" && e.plan_id === planId && typeof e.reviewed_sha256 === "string" && e.reviewed_sha256 !== planSha256)
    .at(-1);
  if (!priorReview?.reviewed_sha256) return "";

  const priorReviewPath = abs(ctx, "plan-reviews", planId, priorReview.reviewed_sha256.slice(0, 8), "plan-review.json");
  const priorFindings = readPriorFindings(priorReviewPath);
  if (!priorFindings || priorFindings.length === 0) return "";

  const responsesPath = abs(ctx, "plan-reviews", planId, planSha256.slice(0, 8), "responses.json");
  const stored = readStoredResponses(responsesPath);
  const responseMap = new Map<string, ReviewResponse>(stored?.responses.map((r) => [r.id, r]));

  const lines = [
    "## Prior findings and responses",
    "",
    "Use this context when reviewing the revised plan.",
    "If you reject a CONTEST response, re-raise it as a NEW blocker finding with a new id.",
    "",
  ];

  for (const finding of priorFindings) {
    const id = finding.id ?? "(no id)";
    lines.push(`- ${id} [${finding.severity}]: ${finding.text}`);
    if (finding.id) {
      const response = responseMap.get(finding.id);
      if (response) {
        const citation = typeof response.citation === "string" && response.citation.trim() !== "" ? ` (citation: ${response.citation})` : "";
        lines.push(`  - response: ${response.action} — ${response.note}${citation}`);
      } else {
        lines.push("  - response: (none provided)");
      }
    } else {
      lines.push("  - response: (legacy finding without id)");
    }
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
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

  const sha8 = plan.latest_sha256.slice(0, 8);
  const reviewDir = abs(ctx, "plan-reviews", planId, sha8);
  mkdirSync(reviewDir, { recursive: true });
  const reviewPath = join(reviewDir, "plan-review.json");
  const capsulePath = join(reviewDir, "capsule.md");
  const factoryMd = existsSync(join(ctx.root, "FACTORY.md")) ? readFileSync(join(ctx.root, "FACTORY.md"), "utf8") : "";
  const planRole = cfg.roles.find((r) => r.stage === "PLAN");
  const adapterRole = planReviewEnvRole(cfg);
  const roleBody = planRole ? (existsSync(fpath(ctx, "roles", `${planRole.id}.md`)) ? readFileSync(fpath(ctx, "roles", `${planRole.id}.md`), "utf8") : "") : "";
  const rubricText = PLAN_REVIEW_RUBRIC.map((r) => `- ${r.id}: ${r.criterion}`).join("\n");
  const previous = priorSection(ctx, planId, plan.latest_sha256);
  writeFileSync(capsulePath, `# Plan review: ${planId} @ ${sha8}\n\nReview this plan against the fixed rubric.\n\nWrite ${reviewPath} as:\n{"criteria":[{"id","score":0|1,"citation"}],"findings":[{"id":"F-1","severity":"blocker"|"note","text"}]}\n\n## Plan body\n\n${plan.plan_body}\n\n## Fixed plan rubric\n\n${rubricText}\n\n${previous}## PLAN role body\n\n${roleBody}\n\n## FACTORY.md\n\n${factoryMd}\n`);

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
  if (!parsed) parsed = { criteria: [], findings: [{ id: "F-1", severity: "blocker", text: "review output missing or malformed" }] };

  const blockers = parsed.findings.filter((f) => f.severity === "blocker").length;
  const notes = parsed.findings.filter((f) => f.severity === "note").length;
  const passRubric = PLAN_REVIEW_RUBRIC.every((req) => parsed.criteria.some((c) => c.id === req.id && c.score === 1 && c.citation.trim() !== ""));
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
