import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { EfkError } from "../errors";
import { parseYaml, resolvePlanReviewLenses, validateConfig, type Config } from "../config";
import { configFile, type Ctx } from "../ctx";

/** Pure: reads the draft, writes nothing. Throws the first topology problem. */
export function validateDraft(path: string): Config {
  const { problems, config } = validateConfig(parseYaml(readFileSync(path, "utf8"), path));
  if (!config) {
    const first = problems[0];
    throw new EfkError(first?.code ?? "DRAFT_INVALID", problems.map((p) => `${p.code}: ${p.message}`).join("; "), "Fix the draft and re-run `efk validate`.");
  }
  if (config.plan_review) {
    resolvePlanReviewLenses(config, resolve(dirname(path)));
  }
  return config;
}

export function validate(ctx: Ctx, draftPath: string = configFile(ctx)): Config {
  return validateDraft(resolve(draftPath));
}
