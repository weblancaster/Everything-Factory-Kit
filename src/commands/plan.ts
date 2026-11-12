import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256 } from "../hash";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { mutate, effectiveTier } from "../state";
import { parsePlan } from "../plan";
import { loadConfig, parseYaml } from "../config";
import { scrubString } from "../scrub";
import { resolveCurrentModel } from "../model-family";
import { readEvents } from "../events";
import { replay } from "../replay";
import { loadUserModelDefault } from "../user-config";
import { readPriorFindings } from "./plan-review";

type RevisionResponse = { id: string; action: "FIX" | "CONTEST"; note: string; citation?: string };

const findingId = /^F-[1-9][0-9]*$/;

function planReviewPath(ctx: Ctx, planId: string, planSha256: string): string {
  return resolve(join(fpath(ctx, "plan-reviews", planId, planSha256.slice(0, 8), "plan-review.json")));
}

function responsesPath(ctx: Ctx, planId: string, planSha256: string): string {
  return resolve(join(fpath(ctx, "plan-reviews", planId, planSha256.slice(0, 8), "responses.json")));
}

function parseResponsesFile(file: string): RevisionResponse[] {
  const bad = (message: string) => new EfkError("RESPONSES_INCOMPLETE", message, "Answer every blocker id with exactly one response: {id, action: FIX|CONTEST, note, citation?}.");
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, "utf8"), "responses");
  } catch {
    throw bad("responses file is not valid YAML/JSON");
  }

  const raw = Array.isArray(parsed)
    ? parsed
    : (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { responses?: unknown }).responses) ? (parsed as { responses: unknown[] }).responses : null);
  if (!raw) throw bad("responses file must be a list or {responses:[...]} ");

  const out: RevisionResponse[] = [];
  for (const row of raw) {
    const rec = row as { id?: unknown; action?: unknown; note?: unknown; citation?: unknown };
    if (typeof rec.id !== "string" || !findingId.test(rec.id)) throw bad("each response needs id like F-1");
    if (rec.action !== "FIX" && rec.action !== "CONTEST") throw bad(`response ${rec.id}: action must be FIX or CONTEST`);
    if (typeof rec.note !== "string" || rec.note.trim() === "") throw bad(`response ${rec.id}: note is required`);
    if (rec.citation !== undefined && typeof rec.citation !== "string") throw bad(`response ${rec.id}: citation must be a string when present`);
    out.push({ id: rec.id, action: rec.action, note: rec.note, ...(rec.citation === undefined ? {} : { citation: rec.citation }) });
  }
  return out;
}

function enforceBlockerResponses(ctx: Ctx, planId: string, latestSha: string, responsesFile?: string): { prior_review_sha256: string; responses: RevisionResponse[] } | null {
  const latestReview = readEvents(ctx)
    .filter((e) => e.event === "plan_reviewed" && e.plan_id === planId && e.reviewed_sha256 === latestSha)
    .at(-1);
  if (!latestReview || latestReview.review_verdict !== "fail") return null;

  const findings = readPriorFindings(planReviewPath(ctx, planId, latestSha));
  if (!findings) return null;

  const blockers = findings.filter((f) => f.severity === "blocker");
  if (blockers.length === 0) return null;

  if (blockers.some((f) => !f.id || !findingId.test(f.id))) {
    process.stderr.write("WARN prior failed review has blocker findings without stable ids; skipping --responses enforcement\n");
    return null;
  }

  if (!responsesFile) {
    throw new EfkError(
      "RESPONSES_INCOMPLETE",
      "missing --responses for revision after failed plan review",
      "Pass `--responses <file>` with one response per blocker id.",
    );
  }

  const responses = parseResponsesFile(responsesFile);
  const blockerIds = blockers.map((b) => b.id as string);
  const counts = new Map<string, number>();
  for (const response of responses) counts.set(response.id, (counts.get(response.id) ?? 0) + 1);

  const missing = blockerIds.filter((id) => (counts.get(id) ?? 0) === 0);
  const duplicates = blockerIds.filter((id) => (counts.get(id) ?? 0) > 1);
  const extras = responses.map((r) => r.id).filter((id) => !blockerIds.includes(id));

  if (missing.length > 0 || duplicates.length > 0 || extras.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
    if (duplicates.length > 0) parts.push(`duplicate: ${duplicates.join(", ")}`);
    if (extras.length > 0) parts.push(`unknown: ${extras.join(", ")}`);
    throw new EfkError(
      "RESPONSES_INCOMPLETE",
      `responses do not match failed blocker ids (${parts.join("; ")})`,
      "Provide exactly one response per blocker id and no extras.",
    );
  }

  return {
    prior_review_sha256: latestSha,
    responses,
  };
}

export function planAdd(ctx: Ctx, file: string, opts: { responsesFile?: string } = {}): string {
  const cfg = loadConfig(ctx);
  const raw = readFileSync(file, "utf8");
  const scrubbed = scrubString(raw);
  if (scrubbed !== raw)
    throw new EfkError("PLAN_HAS_SECRET", "Plan text contains secrets and would be scrubbed.", "Remove secrets from the plan and re-run `efk plan add`.");
  const plan = parsePlan(scrubbed, cfg);
  for (const t of plan.tasks) {
    if (t.workflow) {
      const wfPath = fpath(ctx, "workflows", `${t.workflow}.md`);
      if (!existsSync(wfPath)) {
        throw new EfkError(
          "PLAN_INVALID",
          `task ${t.id}: unknown workflow ${t.workflow}`,
          "Run `efk import-workflows` first.",
        );
      }
    }
  }

  const board = replay(readEvents(ctx));
  const existing = board.plans[plan.id];
  const priorResolution = existing?.latest_sha256 ? enforceBlockerResponses(ctx, plan.id, existing.latest_sha256, opts.responsesFile) : null;

  const planSha = sha256(scrubbed);
  if (priorResolution) {
    const path = responsesPath(ctx, plan.id, planSha);
    mkdirSync(resolve(join(path, "..")), { recursive: true });
    writeFileSync(path, `${JSON.stringify(priorResolution, null, 2)}\n`);
  }

  mutate(ctx, (tx) => {
    const current = tx.board().plans[plan.id];
    tx.emit({
      event: current ? "plan_revised" : "plan_added",
      plan_id: plan.id,
      tier: plan.tier,
      plan_body: scrubbed,
      plan_sha256: planSha,
      author_model: resolveCurrentModel(ctx.model, loadUserModelDefault()),
    });

    // After revision, re-approval should enqueue/cancel unstarted tasks based on the new plan.
    const b = tx.board();
    if (current?.approved_sha256 && current.approved_sha256 !== planSha) {
      const specById = new Map(plan.tasks.map((t) => [t.id, t]));
      for (const task of plan.tasks) {
        const task_id = `${plan.id}.${task.id}`;
        const cur = b.tasks[task_id];
        if (!cur || cur.status === "queued") {
          tx.emit({
            event: "task_queued",
            plan_id: plan.id,
            task_id,
            lineage_id: task_id,
            role: task.role,
            status: "queued",
            tier: effectiveTier(tx.cfg, plan.tier, task.role, task.checks, []),
            plan_sha256: planSha,
          });
        }
      }
      for (const t of Object.values(b.tasks).filter((x) => x.plan_id === plan.id && x.status === "queued")) {
        const short = t.task_id.slice(`${plan.id}.`.length);
        if (!specById.has(short)) tx.emit({ event: "task_cancelled", plan_id: plan.id, task_id: t.task_id, lineage_id: t.lineage_id, role: t.role, status: "cancelled", tier: t.tier, attempt: t.attempt, run_id: t.run_id });
      }
    }
  });
  return plan.id;
}
