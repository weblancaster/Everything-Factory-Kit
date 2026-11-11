import { existsSync, readFileSync } from "node:fs";
import { sha256 } from "../hash";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { mutate, effectiveTier } from "../state";
import { parsePlan } from "../plan";
import { loadConfig } from "../config";
import { scrubString } from "../scrub";
import { resolveCurrentModel } from "../model-family";

export function planAdd(ctx: Ctx, file: string): string {
  const cfg = loadConfig(ctx);
  const raw = readFileSync(file, "utf8");
  const scrubbed = scrubString(raw);
  if (scrubbed !== raw)
    throw new EfkError("PLAN_HAS_SECRET", "Plan text contains secrets and would be scrubbed.", "Remove secrets from the plan and re-run `efk plan add`." );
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
  const planSha = sha256(scrubbed);
  mutate(ctx, (tx) => {
    const existing = tx.board().plans[plan.id];
    tx.emit({
      event: existing ? "plan_revised" : "plan_added",
      plan_id: plan.id,
      tier: plan.tier,
      plan_body: scrubbed,
      plan_sha256: planSha,
      author_model: resolveCurrentModel(ctx.model),
    });

    // After revision, re-approval should enqueue/cancel unstarted tasks based on the new plan.
    const b = tx.board();
    if (existing?.approved_sha256 && existing.approved_sha256 !== planSha) {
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
