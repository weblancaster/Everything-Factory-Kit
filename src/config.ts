import { existsSync, readFileSync } from "node:fs";
import { EfkError, type ErrorCode } from "./errors";
import { fpath, type Ctx } from "./ctx";
import { STAGES, TIERS, type Stage, type Tier } from "./events";

export type Role = { id: string; stage: Stage; body?: string; adapter?: string; env_allow: string[]; requires_pr: boolean };
export type Adapter = { mode: "run" | "pull"; worker_cmd?: string; model?: string; usage_log?: "pi-json" };
export type Check = { id: string; kind: "script"; command: string; timeout_sec: number; file?: string };
export type TierRule = { match: { role?: string; artifact?: string; check?: string }; min_tier: Tier };
export type ApprovalMode = "tty" | "chat";

export type SkillsConfig = {
  official_orgs: string[];
  audit_cmd?: string;
  audit_model?: string;
};

export type LimitsConfig = {
  max_producers: number;
};

export type NotifyConfig = {
  enabled: boolean;
  quiet_hours?: string;
  digest?: "off" | "daily";
  digest_at?: string;
};

export type Config = {
  name: string;
  index?: string;
  approval: ApprovalMode;
  roles: Role[];
  checks: Check[];
  budgets: { claim_ttl_sec: number; wall_sec: number; max_active_runs: number };
  limits: LimitsConfig;
  adapters: Record<string, Adapter>;
  plan_review?: { adapter: string; required: boolean };
  tiers: { rules: TierRule[] };
  release: { command: string };
  skills: SkillsConfig;
  notify: NotifyConfig;
};

export const MAX_INDEX_LINES = 100;
export const MAX_ROLE_LINES = 120;
const lines = (s: string) => s.replace(/\n$/, "").split("\n").length;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type Problem = { code: ErrorCode; message: string };

export function parseYaml(text: string, what: string): unknown {
  try {
    return Bun.YAML.parse(text);
  } catch (e) {
    throw new EfkError("YAML_INVALID", `${what} is not valid YAML: ${(e as Error).message}`, "Fix the YAML syntax.");
  }
}

/** All topology problems in a draft/config. Empty array = valid. Pure; writes nothing. */
export function validateConfig(raw: unknown): { problems: Problem[]; config: Config | null } {
  const problems: Problem[] = [];
  const bad = (code: ErrorCode, message: string) => problems.push({ code, message });
  if (!isObj(raw)) return { problems: [{ code: "DRAFT_INVALID", message: "draft must be a YAML mapping" }], config: null };

  const rolesRaw = Array.isArray(raw.roles) ? raw.roles : [];
  const roles: Role[] = [];
  for (const r of rolesRaw) {
    if (!isObj(r) || typeof r.id !== "string" || !r.id) {
      bad("ROLE_INVALID", "every role needs a string id");
      continue;
    }
    if (typeof r.stage !== "string" || !(STAGES as readonly string[]).includes(r.stage)) {
      bad("ROLE_STAGE_INVALID", `role ${r.id}: stage must be exactly one of ${STAGES.join(", ")}`);
      continue;
    }
    if (roles.some((x) => x.id === r.id)) bad("ROLE_DUPLICATE", `role ${r.id} is defined twice`);
    // Env var NAMES only: a value (anything with "=" or odd characters) is rejected so a secret can't land in efk.yaml.
    const envAllow = Array.isArray(r.env_allow) ? r.env_allow : [];
    const badEnv = envAllow.find((n) => typeof n !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
    if (badEnv !== undefined) {
      bad("ENV_ALLOW_INVALID", `role ${r.id}: env_allow takes variable names only (like PATH), never values`);
      continue;
    }
    if (r.requires_pr !== undefined && typeof r.requires_pr !== "boolean") {
      bad("ROLE_INVALID", `role ${r.id}: requires_pr must be true or false`);
      continue;
    }
    if (r.requires_pr === true && r.stage !== "PRODUCE") {
      bad("ROLE_INVALID", `role ${r.id}: requires_pr is only allowed on PRODUCE roles`);
      continue;
    }
    roles.push({
      id: r.id, stage: r.stage as Stage, body: typeof r.body === "string" ? r.body : undefined,
      adapter: typeof r.adapter === "string" ? r.adapter : undefined, env_allow: envAllow as string[],
      requires_pr: r.requires_pr === true,
    });
  }
  const adapters: Record<string, Adapter> = {};
  for (const [name, a] of Object.entries(isObj(raw.adapters) ? raw.adapters : {})) {
    if (
      !isObj(a) ||
      (a.mode !== "run" && a.mode !== "pull") ||
      (a.mode === "run" && (typeof a.worker_cmd !== "string" || !a.worker_cmd)) ||
      ("model" in a && (typeof a.model !== "string" || a.model.trim() === ""))
    ) {
      bad("ADAPTER_INVALID", `adapters.${name}: needs mode run (with worker_cmd) or pull, and optional model as a non-empty string`);
      continue;
    }
    const worker_cmd = typeof a.worker_cmd === "string" ? a.worker_cmd : undefined;
    const model = typeof a.model === "string" ? a.model : undefined;
    const usage_log = "usage_log" in a ? a.usage_log : undefined;
    if (usage_log !== undefined && usage_log !== "pi-json") {
      bad("CONFIG_INVALID", `adapters.${name}: usage_log must be exactly "pi-json" when set`);
      continue;
    }
    if (usage_log !== undefined && a.mode !== "run") {
      bad("CONFIG_INVALID", `adapters.${name}: usage_log is only valid for mode: run adapters`);
      continue;
    }
    if (a.mode === "run" && worker_cmd?.includes("{model}") && !model) {
      bad("ADAPTER_INVALID", `adapters.${name}: worker_cmd uses {model} but adapters.${name}.model is not set`);
      continue;
    }
    if (usage_log === "pi-json" && (!worker_cmd || !worker_cmd.includes("--mode json"))) {
      bad("CONFIG_INVALID", `adapters.${name}: usage_log pi-json requires worker_cmd to include --mode json`);
      continue;
    }
    adapters[name] = {
      mode: a.mode,
      worker_cmd,
      model,
      ...(usage_log === "pi-json" ? { usage_log } : {}),
    };
  }
  for (const r of roles) if (r.adapter && !adapters[r.adapter]) bad("ADAPTER_UNKNOWN", `role ${r.id}: adapter ${r.adapter} is not defined under adapters`);
  let max_producers = 3;
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) {
      bad("CONFIG_INVALID", "limits must be a YAML mapping");
    } else if (raw.limits.max_producers !== undefined) {
      if (
        typeof raw.limits.max_producers !== "number" ||
        !Number.isInteger(raw.limits.max_producers) ||
        raw.limits.max_producers < 1 ||
        raw.limits.max_producers > 12
      ) {
        bad("CONFIG_INVALID", "limits.max_producers must be an integer between 1 and 12");
      } else {
        max_producers = raw.limits.max_producers;
      }
    }
  }

  const count = (s: Stage) => roles.filter((r) => r.stage === s).length;
  if (count("PLAN") !== 1) bad("PLAN_ROLE_COUNT", `exactly 1 PLAN role required, found ${count("PLAN")}`);
  if (count("PRODUCE") > max_producers) bad("PRODUCERS_GT_3", `at most ${max_producers} PRODUCE roles (limits.max_producers), found ${count("PRODUCE")}`);
  if (count("PRODUCE") === 0) bad("NO_PRODUCER", "at least 1 PRODUCE role required");
  if (count("VERIFY") < 1) bad("NO_VERIFIER", "at least 1 VERIFY role required");
  if (count("RELEASE") < 1) bad("NO_RELEASER", "at least 1 RELEASE role required");

  const checks: Check[] = [];
  for (const c of Array.isArray(raw.checks) ? raw.checks : []) {
    if (!isObj(c) || typeof c.id !== "string" || c.kind !== "script" || typeof c.command !== "string" || !c.command) continue;
    checks.push({
      id: c.id, kind: "script", command: c.command,
      timeout_sec: typeof c.timeout_sec === "number" && c.timeout_sec > 0 ? c.timeout_sec : 60,
      file: typeof c.file === "string" ? c.file : undefined,
    });
  }
  if (checks.length === 0) bad("NO_DETERMINISTIC_CHECK", "at least 1 check with kind: script and a command is required");

  if (typeof raw.index === "string" && lines(raw.index) > MAX_INDEX_LINES)
    bad("INDEX_TOO_LONG", `FACTORY.md is ${lines(raw.index)} lines; max ${MAX_INDEX_LINES}`);
  for (const r of roles)
    if (r.body && lines(r.body) > MAX_ROLE_LINES) bad("ROLE_TOO_LONG", `roles/${r.id}.md is ${lines(r.body)} lines; max ${MAX_ROLE_LINES}`);

  const budgets = isObj(raw.budgets) ? raw.budgets : {};

  const skillsRaw = isObj(raw.skills) ? raw.skills : {};
  const officialRaw = Array.isArray(skillsRaw.official_orgs) ? skillsRaw.official_orgs : [];
  const official_orgs: string[] = [];
  for (const entry of officialRaw) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9-]+$/.test(entry)) {
      bad("SKILLS_CONFIG_INVALID", "skills.official_orgs entries must match ^[A-Za-z0-9-]+$");
      continue;
    }
    if (!official_orgs.includes(entry)) official_orgs.push(entry);
  }
  const audit_cmd = typeof skillsRaw.audit_cmd === "string" ? skillsRaw.audit_cmd.trim() : undefined;
  if (skillsRaw.audit_cmd !== undefined && (!audit_cmd || audit_cmd.length === 0))
    bad("SKILLS_CONFIG_INVALID", "skills.audit_cmd must be a non-empty string");
  const audit_model = typeof skillsRaw.audit_model === "string" ? skillsRaw.audit_model.trim() : undefined;
  if (skillsRaw.audit_model !== undefined && (!audit_model || audit_model.length === 0))
    bad("SKILLS_CONFIG_INVALID", "skills.audit_model must be a non-empty string when set");
  if (audit_cmd?.includes("{model}") && !audit_model)
    bad("SKILLS_CONFIG_INVALID", "skills.audit_cmd uses {model} but skills.audit_model is not set");
  let plan_review: { adapter: string; required: boolean } | undefined;
  if (raw.plan_review !== undefined) {
    if (!isObj(raw.plan_review) || typeof raw.plan_review.adapter !== "string" || raw.plan_review.adapter.trim() === "" || typeof raw.plan_review.required !== "boolean") {
      bad("CONFIG_INVALID", "plan_review must be { adapter: <name>, required: <bool> }");
    } else if (!adapters[raw.plan_review.adapter]) {
      bad("CONFIG_INVALID", `plan_review.adapter ${raw.plan_review.adapter} is not defined under adapters`);
    } else if (adapters[raw.plan_review.adapter]?.mode !== "run") {
      bad("CONFIG_INVALID", `plan_review.adapter ${raw.plan_review.adapter} must use mode: run`);
    } else {
      plan_review = { adapter: raw.plan_review.adapter, required: raw.plan_review.required };
    }
  }

  const rules: TierRule[] = [];
  for (const r of isObj(raw.tiers) && Array.isArray(raw.tiers.rules) ? raw.tiers.rules : []) {
    if (!isObj(r) || !isObj(r.match) || !(TIERS as readonly string[]).includes(String(r.min_tier))) {
      bad("TIER_RULE_INVALID", "tiers.rules[] needs match {role|artifact|check} and min_tier AUTO|REVIEWED|HUMAN|FOUNDER");
      continue;
    }
    const m = r.match;
    rules.push({
      match: {
        role: typeof m.role === "string" ? m.role : undefined,
        artifact: typeof m.artifact === "string" ? m.artifact : undefined,
        check: typeof m.check === "string" ? m.check : undefined,
      },
      min_tier: r.min_tier as Tier,
    });
  }
  if (raw.approval !== undefined && raw.approval !== "tty" && raw.approval !== "chat")
    bad("APPROVAL_INVALID", "approval must be tty or chat");

  let notifyConfig: NotifyConfig = { enabled: true, digest: "off" };
  if (raw.notify !== undefined) {
    if (!isObj(raw.notify)) {
      bad("CONFIG_INVALID", "notify must be a YAML mapping");
    } else {
      const n = raw.notify;
      let enabled = true;
      if (n.enabled !== undefined) {
        if (typeof n.enabled !== "boolean") {
          bad("CONFIG_INVALID", "notify.enabled must be a boolean");
        } else {
          enabled = n.enabled;
        }
      }

      let quiet_hours: string | undefined;
      if (n.quiet_hours !== undefined) {
        if (typeof n.quiet_hours !== "string") {
          bad("CONFIG_INVALID", "notify.quiet_hours must be a string in HH-HH format");
        } else {
          const match = /^(\d{2})-(\d{2})$/.exec(n.quiet_hours.trim());
          if (!match) {
            bad("CONFIG_INVALID", "notify.quiet_hours must match HH-HH format (e.g. 22-08)");
          } else {
            const start = parseInt(match[1]!, 10);
            const end = parseInt(match[2]!, 10);
            if (start < 0 || start > 23 || end < 0 || end > 23) {
              bad("CONFIG_INVALID", "notify.quiet_hours hours must be between 00 and 23");
            } else {
              quiet_hours = n.quiet_hours.trim();
            }
          }
        }
      }

      let digest: "off" | "daily" = "off";
      if (n.digest !== undefined) {
        if (n.digest !== "off" && n.digest !== "daily") {
          bad("CONFIG_INVALID", "notify.digest must be 'off' or 'daily'");
        } else {
          digest = n.digest;
        }
      }

      let digest_at: string | undefined;
      if (n.digest_at !== undefined) {
        if (typeof n.digest_at !== "string") {
          bad("CONFIG_INVALID", "notify.digest_at must be a string in HH:MM format");
        } else {
          const match = /^(\d{2}):(\d{2})$/.exec(n.digest_at.trim());
          if (!match) {
            bad("CONFIG_INVALID", "notify.digest_at must match HH:MM format (e.g. 09:00)");
          } else {
            const hh = parseInt(match[1]!, 10);
            const mm = parseInt(match[2]!, 10);
            if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
              bad("CONFIG_INVALID", "notify.digest_at must have valid hour (00-23) and minute (00-59)");
            } else {
              digest_at = n.digest_at.trim();
            }
          }
        }
      }

      notifyConfig = {
        enabled,
        ...(quiet_hours ? { quiet_hours } : {}),
        digest,
        ...(digest_at ? { digest_at } : {}),
      };
    }
  }

  const release = isObj(raw.release) && typeof raw.release.command === "string" ? raw.release.command : "";
  if (problems.length) return { problems, config: null };
  return {
    problems,
    config: {
      name: typeof raw.name === "string" ? raw.name : "factory",
      index: typeof raw.index === "string" ? raw.index : undefined,
      approval: raw.approval === "chat" ? "chat" : "tty",
      roles, checks,
      budgets: {
        claim_ttl_sec: typeof budgets.claim_ttl_sec === "number" ? budgets.claim_ttl_sec : 3600,
        wall_sec: typeof budgets.wall_sec === "number" && budgets.wall_sec > 0 ? budgets.wall_sec : 900,
        max_active_runs: typeof budgets.max_active_runs === "number" && budgets.max_active_runs >= 1 ? budgets.max_active_runs : 1,
      },
      limits: { max_producers },
      adapters,
      ...(plan_review ? { plan_review } : {}),
      tiers: { rules },
      release: { command: release },
      skills: {
        official_orgs,
        audit_cmd,
        audit_model,
      },
      notify: notifyConfig,
    },
  };
}

export function loadConfig(ctx: Ctx): Config {
  const p = fpath(ctx, "efk.yaml");
  if (!existsSync(p)) throw new EfkError("NOT_INITIALIZED", `${p} not found`, "Run `efk init --from <draft>` first.");
  const { problems, config } = validateConfig(parseYaml(readFileSync(p, "utf8"), "efk.yaml"));
  if (!config) throw new EfkError(problems[0]?.code ?? "CONFIG_INVALID", problems.map((x) => x.message).join("; "), "Fix .factory/efk.yaml.");
  return config;
}

const tierRank = (t: Tier): number => {
  if (t === "AUTO") return 0;
  if (t === "REVIEWED") return 1;
  return 2; // HUMAN and legacy FOUNDER are equivalent
};

export const tierMax = (a: Tier, b: Tier): Tier => (tierRank(a) >= tierRank(b) ? a : b);
