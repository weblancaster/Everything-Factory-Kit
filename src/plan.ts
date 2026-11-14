import { existsSync, readFileSync } from "node:fs";
import { EfkError } from "./errors";
import { parseYaml, type Config } from "./config";
import { TIERS, normalizeTier, readEvents, type Tier } from "./events";
import type { Ctx } from "./ctx";
import { planPath } from "./state";
import { replay } from "./replay";

export type PlanTask = {
  id: string;
  role: string;
  description: string;
  checks: string[];
  rubric: { id: string; criterion: string }[];
  workflow?: string;
  steps?: string[];
};
export type Plan = { id: string; tier: Tier; tasks: PlanTask[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parsePlan(text: string, cfg: Config): Plan {
  const bad = (m: string) => new EfkError("PLAN_INVALID", m, "Fix the plan file and re-run `efk plan add`.");
  const raw = parseYaml(text, "plan");
  if (!isObj(raw) || typeof raw.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(raw.id)) throw bad("plan needs an id of letters, digits, - or _");
  const tier = raw.tier ?? "AUTO";
  if (!(TIERS as readonly string[]).includes(String(tier))) throw bad("tier must be AUTO, REVIEWED, or HUMAN");
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) throw bad("plan needs at least one task");
  const tasks: PlanTask[] = [];
  for (const t of raw.tasks) {
    if (!isObj(t) || typeof t.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(t.id) || typeof t.role !== "string") throw bad("every task needs id and role");
    if (tasks.some((x) => x.id === t.id)) throw bad(`duplicate task id ${t.id}`);
    if (!cfg.roles.some((r) => r.id === t.role && r.stage === "PRODUCE")) throw bad(`task ${t.id}: ${t.role} is not a PRODUCE role`);
    const checks = Array.isArray(t.checks) ? t.checks.map(String) : cfg.checks.map((c) => c.id);
    for (const c of checks) if (!cfg.checks.some((x) => x.id === c)) throw bad(`task ${t.id}: unknown check ${c}`);
    const rubric = (Array.isArray(t.rubric) ? t.rubric : []).flatMap((r) =>
      isObj(r) && typeof r.id === "string" && typeof r.criterion === "string" ? [{ id: r.id, criterion: r.criterion }] : [],
    );
    let workflow: string | undefined;
    if ("workflow" in t && t.workflow !== undefined) {
      if (typeof t.workflow !== "string" || !/^[a-z0-9-]+$/.test(t.workflow)) {
        throw bad(`task ${t.id}: invalid workflow name; must match ^[a-z0-9-]+$`);
      }
      workflow = t.workflow;
    }
    let steps: string[] | undefined;
    if ("steps" in t && t.steps !== undefined) {
      if (!Array.isArray(t.steps) || t.steps.some((x) => typeof x !== "string" || x.trim() === "")) {
        throw bad(`task ${t.id}: steps must be an array of non-empty strings`);
      }
      steps = t.steps as string[];
    }
    tasks.push({
      id: t.id,
      role: t.role,
      description: typeof t.description === "string" ? t.description : "",
      checks,
      rubric,
      ...(workflow !== undefined ? { workflow } : {}),
      ...(steps !== undefined ? { steps } : {}),
    });
  }
  return { id: raw.id, tier: normalizeTier(tier as Tier), tasks };
}

export function loadPlan(ctx: Ctx, cfg: Config, planId: string): Plan {
  const fromLog = replay(readEvents(ctx)).plans[planId]?.plan_body;
  if (typeof fromLog === "string" && fromLog.trim() !== "") return parsePlan(fromLog, cfg);
  if (existsSync(planPath(ctx, planId))) return parsePlan(readFileSync(planPath(ctx, planId), "utf8"), cfg);
  throw new EfkError("PLAN_NOT_FOUND", `No plan ${planId}.`, "Run `efk plan add <file>` first.");
}
