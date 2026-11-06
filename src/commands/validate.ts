import { readFileSync } from "node:fs";
import { EfkError } from "../errors";
import { parseYaml, validateConfig, type Config } from "../config";

/** Pure: reads the draft, writes nothing. Throws the first topology problem. */
export function validateDraft(path: string): Config {
  const { problems, config } = validateConfig(parseYaml(readFileSync(path, "utf8"), path));
  if (!config) {
    const first = problems[0];
    throw new EfkError(first?.code ?? "DRAFT_INVALID", problems.map((p) => `${p.code}: ${p.message}`).join("; "), "Fix the draft and re-run `efk validate`.");
  }
  return config;
}
