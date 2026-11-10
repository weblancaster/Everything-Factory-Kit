import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { EfkError } from "../errors";
import { parseYaml } from "../config";
import { fpath, type Ctx } from "../ctx";
import { embeddedExample, embeddedExampleNames } from "../embedded";
import { canonicalJson } from "../replay";
import { renderAgentsMd } from "../render";
import { validateDraft } from "./validate";

/** Validates first; nothing under .factory/ is written unless the draft is valid. */
export function init(ctx: Ctx, draftPath: string): void {
  const cfg = validateDraft(draftPath);
  if (existsSync(fpath(ctx, "efk.yaml"))) throw new EfkError("ALREADY_INITIALIZED", ".factory/efk.yaml already exists.", "Delete .factory/ deliberately if you want to start over.");
  const raw = parseYaml(readFileSync(draftPath, "utf8"), draftPath) as Record<string, unknown>;
  for (const d of ["roles", "checks", "plans", "runs", "artifacts", "workflows"]) mkdirSync(fpath(ctx, d), { recursive: true });

  // Checks that name a file get it copied under .factory/checks so the contract hash covers a stable path.
  const checks = (raw.checks as Record<string, unknown>[]).map((c) => {
    if (typeof c.file !== "string") return c;
    const dest = `.factory/checks/${basename(c.file)}`;
    copyFileSync(resolve(dirname(draftPath), c.file), join(ctx.root, dest));
    return { ...c, file: dest };
  });
  const roles = cfg.roles.map(({ id, stage, adapter, env_allow, requires_pr }) => ({ id, stage, ...(adapter ? { adapter } : {}), ...(env_allow.length ? { env_allow } : {}), ...(requires_pr ? { requires_pr } : {}) }));
  for (const r of cfg.roles) writeFileSync(fpath(ctx, "roles", `${r.id}.md`), r.body ?? `# ${r.id}\n`);
  const { index, ...rest } = raw;
  writeFileSync(fpath(ctx, "efk.yaml"), `${JSON.stringify({ ...rest, roles, checks }, null, 2)}\n`); // JSON is valid YAML
  const factoryMd = typeof index === "string" ? index : `# ${cfg.name}\n`;
  writeFileSync(join(ctx.root, "FACTORY.md"), factoryMd);
  if (!existsSync(join(ctx.root, "AGENTS.md")))
    writeFileSync(join(ctx.root, "AGENTS.md"), renderAgentsMd(factoryMd, cfg.approval, cfg.plan_review?.required === true)); // never clobbers a hand-written AGENTS.md
  writeFileSync(fpath(ctx, "events.jsonl"), "");
  writeFileSync(fpath(ctx, "format"), "3\n");
  writeFileSync(fpath(ctx, "lessons.jsonl"), "");
  writeFileSync(fpath(ctx, "board.json"), canonicalJson({ state_version: 0, plans: {}, tasks: {}, roles: {} }));
  const gi = join(ctx.root, ".gitignore");
  const cur = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!cur.includes(".factory/artifacts")) writeFileSync(gi, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}.factory/artifacts/\n.factory/lock\n.factory/runs/*/worker.log\n.worktrees/\n`);
}

export function initExample(ctx: Ctx, name: string): void {
  const ex = embeddedExample(name);
  if (!ex)
    throw new EfkError("EXAMPLE_NOT_FOUND", `unknown example ${name}`, `Use one of: ${embeddedExampleNames().join(", ")}`);

  const draftPath = join(ctx.root, "factory.yaml");
  if (existsSync(draftPath)) throw new EfkError("EXAMPLE_DEST_EXISTS", "factory.yaml already exists.", "Run in an empty directory, or remove factory.yaml.");
  const checkDir = join(ctx.root, "checks");
  if (existsSync(checkDir)) throw new EfkError("EXAMPLE_DEST_EXISTS", "checks/ already exists.", "Run in an empty directory, or remove checks/.");

  writeFileSync(draftPath, ex["factory.yaml"]);
  mkdirSync(checkDir, { recursive: true });
  for (const [file, content] of Object.entries(ex.checks)) writeFileSync(join(checkDir, file), content);
  init(ctx, draftPath);
}
