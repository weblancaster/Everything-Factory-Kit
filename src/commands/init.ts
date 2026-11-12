import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EfkError } from "../errors";
import { parseYaml, type Config } from "../config";
import { configDir, configFile, fpath, type Ctx } from "../ctx";
import { embeddedExample, embeddedExampleNames } from "../embedded";
import { canonicalJson } from "../replay";
import { AGENTS_MARKER, renderAgentsMd } from "../render";
import { validateDraft } from "./validate";
import { sha256 } from "../hash";

export type ConfigWriteResult = {
  rolesWritten: string[];
  rolesDeleted: string[];
  checksWritten: string[];
  checksDeleted: string[];
  efkYamlWritten: boolean;
  factoryMdWritten: boolean;
  agentsMdWritten: boolean;
};

/**
 * Shared writer for factory configuration files (efk.yaml, checks, roles, FACTORY.md, AGENTS.md).
 * In init mode: writes all roles and checks unconditionally; writes AGENTS.md if it doesn't exist.
 * In apply mode: writes role prompts only if body changed; deletes removed roles; deletes removed check files;
 * updates AGENTS.md only if it carries the AGENTS_MARKER.
 */
export function writeFactoryConfig(
  ctx: Ctx,
  draftPath: string,
  cfg: Config,
  mode: "init" | "apply",
): ConfigWriteResult {
  const raw = parseYaml(readFileSync(draftPath, "utf8"), draftPath) as Record<string, unknown>;
  const result: ConfigWriteResult = {
    rolesWritten: [],
    rolesDeleted: [],
    checksWritten: [],
    checksDeleted: [],
    efkYamlWritten: false,
    factoryMdWritten: false,
    agentsMdWritten: false,
  };

  mkdirSync(fpath(ctx, "checks"), { recursive: true });
  mkdirSync(fpath(ctx, "roles"), { recursive: true });

  // Handle checks: copy check files into .factory/checks/
  const newCheckDestNames = new Set<string>();
  const checks = (raw.checks as Record<string, unknown>[]).map((c) => {
    if (typeof c.file !== "string") return c;
    const destName = basename(c.file);
    newCheckDestNames.add(destName);
    const dest = `.factory/checks/${destName}`;
    const srcPath = resolve(dirname(draftPath), c.file);
    const targetPath = join(ctx.root, dest);
    copyFileSync(srcPath, targetPath);
    result.checksWritten.push(destName);
    return { ...c, file: dest };
  });

  if (mode === "apply") {
    // Delete removed check files from .factory/checks/
    const checksDir = fpath(ctx, "checks");
    if (existsSync(checksDir)) {
      for (const f of readdirSync(checksDir)) {
        if (!newCheckDestNames.has(f)) {
          try {
            unlinkSync(join(checksDir, f));
            result.checksDeleted.push(f);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  // Handle roles: write prompt files
  const newRoleIds = new Set(cfg.roles.map((r) => r.id));
  for (const r of cfg.roles) {
    const roleFile = fpath(ctx, "roles", `${r.id}.md`);
    const newBody = r.body ?? `# ${r.id}\n`;
    if (mode === "init") {
      writeFileSync(roleFile, newBody);
      result.rolesWritten.push(r.id);
    } else {
      const existingBody = existsSync(roleFile) ? readFileSync(roleFile, "utf8") : null;
      if (existingBody === null || sha256(existingBody) !== sha256(newBody)) {
        writeFileSync(roleFile, newBody);
        result.rolesWritten.push(r.id);
      }
    }
  }

  if (mode === "apply") {
    // Delete removed role prompt files
    const rolesDir = fpath(ctx, "roles");
    if (existsSync(rolesDir)) {
      for (const f of readdirSync(rolesDir)) {
        if (f.endsWith(".md")) {
          const roleId = f.slice(0, -3);
          if (!newRoleIds.has(roleId)) {
            try {
              unlinkSync(join(rolesDir, f));
              result.rolesDeleted.push(roleId);
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  }

  // Write efk.yaml
  const roles = cfg.roles.map(({ id, stage, adapter, env_allow, requires_pr }) => ({
    id,
    stage,
    ...(adapter ? { adapter } : {}),
    ...(env_allow.length ? { env_allow } : {}),
    ...(requires_pr ? { requires_pr } : {}),
  }));
  const { index, ...rest } = raw;

  let planReviewOut = (typeof rest.plan_review === "object" && rest.plan_review !== null) ? { ...(rest.plan_review as Record<string, unknown>) } : undefined;
  if (planReviewOut && Array.isArray(planReviewOut.lenses)) {
    planReviewOut.lenses = planReviewOut.lenses.map((lens) => {
      if (typeof lens !== "object" || lens === null) return lens;
      const row = lens as Record<string, unknown>;
      if (typeof row.standard !== "string" || row.standard.startsWith("builtin:")) return row;
      const src = resolve(dirname(draftPath), row.standard);
      const dest = join(ctx.root, ".factory", row.standard);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      return row;
    });
  }

  const out = {
    ...rest,
    ...(planReviewOut ? { plan_review: planReviewOut } : {}),
    roles,
    checks,
  };
  writeFileSync(fpath(ctx, "efk.yaml"), `${JSON.stringify(out, null, 2)}\n`);
  result.efkYamlWritten = true;

  // Write FACTORY.md
  const factoryMd = typeof index === "string" ? index : `# ${cfg.name}\n`;
  writeFileSync(join(ctx.root, "FACTORY.md"), factoryMd);
  result.factoryMdWritten = true;

  // Handle AGENTS.md
  const agentsPath = join(ctx.root, "AGENTS.md");
  if (mode === "init") {
    if (!existsSync(agentsPath)) {
      writeFileSync(agentsPath, renderAgentsMd(factoryMd, cfg.approval, cfg.plan_review?.required === true));
      result.agentsMdWritten = true;
    }
  } else {
    if (existsSync(agentsPath) && readFileSync(agentsPath, "utf8").startsWith(AGENTS_MARKER)) {
      writeFileSync(agentsPath, renderAgentsMd(factoryMd, cfg.approval, cfg.plan_review?.required === true));
      result.agentsMdWritten = true;
    }
  }

  return result;
}

function copyDraftIntoConfigDir(ctx: Ctx, draftPath: string): string {
  const destinationDraft = configFile(ctx);
  const source = resolve(draftPath);
  if (source === destinationDraft) return destinationDraft;

  const raw = parseYaml(readFileSync(source, "utf8"), source) as Record<string, unknown>;
  mkdirSync(configDir(ctx), { recursive: true });
  copyFileSync(source, destinationDraft);

  const references = new Set<string>();
  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  for (const check of checks) {
    if (typeof check === "object" && check !== null && typeof (check as { file?: unknown }).file === "string") {
      references.add((check as { file: string }).file);
    }
  }
  const planReview = (typeof raw.plan_review === "object" && raw.plan_review !== null) ? (raw.plan_review as Record<string, unknown>) : null;
  const lenses = Array.isArray(planReview?.lenses) ? planReview.lenses : [];
  for (const lens of lenses) {
    if (typeof lens !== "object" || lens === null) continue;
    const standard = (lens as { standard?: unknown }).standard;
    if (typeof standard === "string" && !standard.startsWith("builtin:")) references.add(standard);
  }

  for (const ref of references) {
    const from = resolve(dirname(source), ref);
    const to = resolve(configDir(ctx), ref);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }

  return destinationDraft;
}

/** Validates first; nothing under .factory/ is written unless the draft is valid. */
export function init(ctx: Ctx, draftPath: string): void {
  const cfg = validateDraft(draftPath);
  if (existsSync(fpath(ctx, "efk.yaml")))
    throw new EfkError("ALREADY_INITIALIZED", ".factory/efk.yaml already exists.", "Run `efk apply` to update configuration, or delete `.factory/` deliberately if you want to start over.");

  const sourceDraft = copyDraftIntoConfigDir(ctx, draftPath);

  for (const d of ["roles", "checks", "plans", "runs", "artifacts", "workflows"]) mkdirSync(fpath(ctx, d), { recursive: true });

  writeFactoryConfig(ctx, sourceDraft, cfg, "init");

  writeFileSync(fpath(ctx, "events.jsonl"), "");
  writeFileSync(fpath(ctx, "format"), "3\n");
  writeFileSync(fpath(ctx, "lessons.jsonl"), "");
  writeFileSync(fpath(ctx, "board.json"), canonicalJson({ state_version: 0, plans: {}, tasks: {}, roles: {}, workflows: {} }));
  const gi = join(ctx.root, ".gitignore");
  const cur = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!cur.includes(".factory/artifacts"))
    writeFileSync(gi, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}.factory/artifacts/\n.factory/lock\n.factory/runs/*/worker.log\n.worktrees/\n`);
}

export function initExample(ctx: Ctx, name: string): void {
  const ex = embeddedExample(name);
  if (!ex)
    throw new EfkError("EXAMPLE_NOT_FOUND", `unknown example ${name}`, `Use one of: ${embeddedExampleNames().join(", ")}`);

  const draftPath = configFile(ctx);
  if (existsSync(draftPath)) throw new EfkError("EXAMPLE_DEST_EXISTS", ".factory/config/factory.yaml already exists.", "Run in an empty directory, or remove .factory/config/factory.yaml.");
  const checkDir = join(configDir(ctx), "checks");
  if (existsSync(checkDir)) throw new EfkError("EXAMPLE_DEST_EXISTS", ".factory/config/checks/ already exists.", "Run in an empty directory, or remove .factory/config/checks/.");

  mkdirSync(configDir(ctx), { recursive: true });
  writeFileSync(draftPath, ex["factory.yaml"]);
  mkdirSync(checkDir, { recursive: true });
  for (const [file, content] of Object.entries(ex.checks)) writeFileSync(join(checkDir, file), content);
  for (const [file, content] of Object.entries(ex.files)) {
    const full = join(configDir(ctx), file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  init(ctx, draftPath);
}
