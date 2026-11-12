import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { EfkError } from "../errors";
import { fpath, type Ctx } from "../ctx";
import { loadConfig } from "../config";
import { filterEnv, interpolate, runWorker } from "../spawn";
import { readEvents } from "../events";
import { replay } from "../replay";
import { sha256 } from "../hash";
import { harnessDriftFindings } from "../harness/install";
import { commandLookupCmd, runShell } from "../shell";
import { modelFamily as modelFamilyOf } from "../model-family";
import { planReviewEnvRole } from "../plan-review-role";
import { readDaemonHeartbeat } from "./daemon";
import { getDaemonServiceStatus, type DaemonServiceOptions } from "./daemon-service";

export const modelFamily = modelFamilyOf;

export type Finding = { level: "OK" | "WARN" | "ERROR"; code: string; message: string };
export type SkillsAuditStatus = "configured" | "not configured";

const stripLeadingSegments = (cmd: string): string => {
  let rest = cmd.trim();
  while (rest.length > 0) {
    const env = rest.match(/^\s*[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s*/);
    if (env) {
      rest = rest.slice(env[0].length);
      continue;
    }
    const cd = rest.match(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^&|;]+?)\s*&&\s*/);
    if (cd) {
      rest = rest.slice(cd[0].length);
      continue;
    }
    break;
  }
  return rest.trim();
};
const firstWord = (cmd: string) => stripLeadingSegments(cmd).split(/\s+/)[0] ?? "";
const relativePath = (root: string, p: string) => relative(root, p) || p;
const onPath = (bin: string, platform: NodeJS.Platform = process.platform) => runShell(commandLookupCmd(bin, platform), { stdio: "ignore", platform }).status === 0;
const isExecutableFile = (p: string, platform: NodeJS.Platform = process.platform) => {
  try {
    if (!statSync(p).isFile()) return false;
    if (platform !== "win32") accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function skillsAuditStatus(ctx: Ctx): SkillsAuditStatus {
  return loadConfig(ctx).skills.audit_cmd ? "configured" : "not configured";
}

/** Static checks: config loads, adapters resolve, worker binaries exist, pull-mode env exposure is flagged. */
export function doctor(ctx: Ctx, serviceOpts?: DaemonServiceOptions): Finding[] {
  const cfg = loadConfig(ctx);
  const out: Finding[] = [{ level: "OK", code: "CONFIG_VALID", message: `${cfg.name}: ${cfg.roles.length} roles, ${cfg.checks.length} checks` }];
  if (cfg.release.command.trim() !== "" && cfg.cancel.command.trim() === "") {
    out.push({ level: "WARN", code: "CANCEL_HOOK_MISSING", message: "release.command is set but cancel.command is empty" });
  }
  for (const [name, a] of Object.entries(cfg.adapters)) {
    if (a.mode !== "run" || !a.worker_cmd) continue;
    const cmd = a.worker_cmd.replaceAll("{root}", resolve(ctx.root)).replaceAll("{model}", a.model ?? "");
    const bin = firstWord(cmd);
    const explicitPath = bin.includes("/") || bin.includes("\\");
    const ok = explicitPath ? isExecutableFile(bin) : onPath(bin);
    out.push(ok ? { level: "OK", code: "ADAPTER_BIN_FOUND", message: `adapter ${name}: ${bin}` } : { level: "ERROR", code: "ADAPTER_BIN_MISSING", message: `adapter ${name}: ${explicitPath ? `\`${bin}\` is not an executable file` : `\`${bin}\` is not on PATH`}` });
  }
  const produceWithModel = cfg.roles
    .filter((x) => x.stage === "PRODUCE")
    .flatMap((r) => {
      const a = r.adapter ? cfg.adapters[r.adapter] : undefined;
      if (a?.mode !== "run" || !a.model) return [];
      return [{ roleId: r.id, family: modelFamily(a.model) }];
    });
  if (produceWithModel.length > 0) {
    for (const v of cfg.roles.filter((x) => x.stage === "VERIFY")) {
      const a = v.adapter ? cfg.adapters[v.adapter] : undefined;
      if (a?.mode !== "run") continue;
      if (!a.model) {
        out.push({ level: "WARN", code: "MODEL_FAMILY_UNKNOWN", message: `role ${v.id}: set adapters.${v.adapter}.model so doctor can check the checker uses a different model family` });
        continue;
      }
      const fv = modelFamily(a.model);
      for (const p of produceWithModel) {
        out.push(
          p.family === fv
            ? { level: "WARN", code: "SAME_MODEL_FAMILY", message: `role ${p.roleId} and role ${v.id} both use ${fv} models; use a different model family for the checker` }
            : { level: "OK", code: "MODEL_FAMILY_SPLIT", message: `role ${p.roleId} (${p.family}) vs role ${v.id} (${fv})` },
        );
      }
    }
  }
  const board = replay(readEvents(ctx));

  if (cfg.plan_review) {
    const envRole = planReviewEnvRole(cfg);
    if (!envRole || !envRole.env_allow.includes("PATH")) {
      out.push({
        level: "WARN",
        code: "PLAN_REVIEW_ENV_NO_PATH",
        message: `plan review env_allow omits PATH (${envRole ? `role ${envRole.id}` : "no PLAN/adapter-bound role found"}); worker_cmd binaries may not resolve`,
      });
    }
    const lensIds = (cfg.plan_review.lenses ?? [{ id: "readiness", standard: "builtin:readiness" }]).map((l) => l.id);
    out.push({ level: "OK", code: "PLAN_REVIEW_LENSES", message: `plan review lenses: ${lensIds.join(", ")}` });
  }

  for (const r of cfg.roles.filter((x) => x.stage === "PRODUCE" || x.stage === "VERIFY")) {
    const a = r.adapter ? cfg.adapters[r.adapter] : undefined;
    if (a?.mode === "run") continue;
    out.push({ level: "WARN", code: "PULL_MODE_ENV_UNFILTERED", message: `role ${r.id} runs in pull mode: the host harness's full environment (including secrets) is visible to it; env_allow applies to run-loop only` });

  }

  for (const r of cfg.roles.filter((x) => x.stage === "PRODUCE")) {
    const entry = board.roles[r.id];
    const hasGate = Boolean(entry?.approved_sha256) || Object.keys(entry?.references ?? {}).length > 0;
    if (!hasGate || !entry?.approved_sha256) continue;
    const p = fpath(ctx, "roles", `${r.id}.md`);
    if (!existsSync(p)) {
      out.push({ level: "WARN", code: "ROLE_PROMPT_UNAPPROVED_EDIT", message: `role ${r.id}: missing ${relativePath(ctx.root, p)}` });
      continue;
    }
    if (sha256(readFileSync(p, "utf8")) !== entry.approved_sha256)
      out.push({ level: "WARN", code: "ROLE_PROMPT_UNAPPROVED_EDIT", message: `role ${r.id}: ${relativePath(ctx.root, p)} differs from approved prompt` });
  }

  out.push(...harnessDriftFindings(ctx.root));

  // Daemon service staleness check
  const serviceStatus = getDaemonServiceStatus(ctx, serviceOpts);
  if (serviceStatus.installed) {
    const hb = readDaemonHeartbeat(ctx);
    const intervalSec = 30; // default interval
    const thresholdMs = 3 * intervalSec * 1000;
    const nowMs = ctx.now().getTime();
    if (!hb || !hb.last_tick_at) {
      out.push({
        level: "WARN",
        code: "DAEMON_SERVICE_STALE",
        message: "daemon service is installed but daemon heartbeat has never ticked",
      });
    } else {
      const lastTickMs = new Date(hb.last_tick_at).getTime();
      const ageMs = nowMs - lastTickMs;
      if (ageMs > thresholdMs) {
        out.push({
          level: "WARN",
          code: "DAEMON_SERVICE_STALE",
          message: `daemon service is installed but daemon heartbeat is stale (${Math.round(ageMs / 1000)}s old > ${3 * intervalSec}s)`,
        });
      }
    }
  }

  return out;
}

/** Sends a nonce task through an adapter's worker_cmd. Passes iff result.json.summary contains the nonce within the timeout. */
export async function canary(ctx: Ctx, adapterName?: string): Promise<{ adapter: string; nonce: string }> {
  const cfg = loadConfig(ctx);
  const names = adapterName ? [adapterName] : Object.entries(cfg.adapters).filter(([, a]) => a.mode === "run").map(([n]) => n);
  const name = names[0];
  const adapter = name ? cfg.adapters[name] : undefined;
  if (!name || !adapter || adapter.mode !== "run" || !adapter.worker_cmd)
    throw new EfkError("CANARY_NO_ADAPTER", "No adapter with mode: run to test.", "Define adapters.<name> with a worker_cmd, or pass --adapter <name>.");

  const nonce = `NONCE-${randomBytes(6).toString("hex")}`;
  const dir = fpath(ctx, "canary", nonce);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ branch: "main" }));
  const capsule = join(dir, "capsule.md");
  writeFileSync(capsule, `# Canary\n\nWrite ${join(dir, "result.json")} as {"summary": "<one line containing ${nonce}>", "artifacts": []}. Do nothing else.\n`);
  const role = cfg.roles.find((r) => r.adapter === name);
  const env = filterEnv(process.env, role?.env_allow ?? [], { EFK_RUN_ID: nonce, EFK_RUN_DIR: dir });
  const timeoutMs = ctx.canaryTimeoutMs ?? 120_000;
  const w = await runWorker({
    cmd: interpolate(adapter.worker_cmd, {
      capsule_path: capsule,
      run_dir: dir,
      artifacts_dir: dir,
      root: resolve(ctx.root),
      model: adapter.model ?? "",
    }),
    cwd: ctx.root,
    env,
    timeoutMs,
    graceMs: ctx.graceMs,
    logPath: join(dir, "worker.log"),
  });

  let summary = "";
  try {
    summary = String((JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as { summary?: unknown }).summary ?? "");
  } catch {
    /* no or unreadable result.json = fail */
  }
  if (w.timedOut || !summary.includes(nonce))
    throw new EfkError("CANARY_FAILED", w.timedOut ? `adapter ${name} did not finish within ${timeoutMs / 1000}s.` : `adapter ${name} finished (exit ${w.code}) but result.json.summary did not contain the nonce.`, `See the last lines of worker.log (JSON events with --mode json): ${join(dir, "worker.log")}; fix worker_cmd.`);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  return { adapter: name, nonce };
}
