import { EfkError, ERROR_CODES } from "../errors";
import { embeddedCheckTemplate, embeddedDraftTemplate, embeddedGuide, embeddedPlanTemplate } from "../embedded";
import { productionHarnessAdapterIds } from "../harness/registry";
import { COMMANDS, HUMAN_VERBS } from "./registry";

export function renderReference(): string {
  const commands = COMMANDS
    .map((c) => {
      const usage = ["efk", c.verb, c.args].filter(Boolean).join(" ");
      const flags = c.flags.length ? c.flags.join(", ") : "(none)";
      return `### ${c.verb}\n- Usage: \`${usage}\`\n- Flags: ${flags}\n- JSON output: ${c.json}\n- Supports --op-id: ${c.supportsOpId ? "yes" : "no"}`;
    })
    .join("\n\n");

  const hidden = new Set(["SCORER_INVALID", "SCORER_UNKNOWN", "SCORE_EXISTS"]);
  const errors = Object.entries(ERROR_CODES)
    .filter(([code]) => !hidden.has(code))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, remediation]) => `- \`${code}\`: ${remediation}`)
    .join("\n");

  const humanVerbs = HUMAN_VERBS.map((v) => `\`${v}\``).join(", ");

  return [
    "## CLI reference",
    "",
    "All mutation retries should reuse the same `--op-id`; duplicate operations are treated as success.",
    "",
    "### Commands",
    commands,
    "",
    "### Error codes and remediation",
    errors,
    "",
    "### Approval rules",
    "- Approval words must come from the user.",
    `- Human-decision verbs: ${humanVerbs}.`,
    "- `--by-chat` is only for factories set to chat approval.",
    "- In chat mode, run `efk pending --json`, show the human each item's summary (plan summaries include review notes after independent plan review passes), then run its `command` with `--quote` set to the human's exact words and `--confirm <token>` (required; `APPROVAL_STALE` means re-show and re-ask).",
    "- Workers never perform chat approvals.",
  ].join("\n");
}

const harnessIds = (): string[] => [...productionHarnessAdapterIds(), "generic"];

export const guide = (opts: { reference?: boolean; draftTemplate?: boolean; checkTemplate?: boolean; planTemplate?: boolean; harness?: string; name?: string } = {}): string => {
  if (opts.reference) return renderReference();
  if (opts.draftTemplate) return embeddedDraftTemplate();
  if (opts.checkTemplate) return embeddedCheckTemplate();
  if (opts.planTemplate) return embeddedPlanTemplate();
  if (!opts.harness) return embeddedGuide();

  const ids = harnessIds();
  if (!ids.includes(opts.harness)) throw new EfkError("UNKNOWN_HARNESS", `unknown harness id ${opts.harness}`, `Use one of: ${ids.join(", ")}.`);

  const nameLines = opts.name ? [`workspace folder: ~/EFK/${opts.name}`] : [];
  return [
    `# Harness: ${opts.harness}`,
    "",
    `export EFK_ACTOR=agent:${opts.harness}`,
    ...nameLines,
    "",
    embeddedGuide(),
    "",
    "## Finish",
    "",
    "In your factory folder, run:",
    "",
    "```sh",
    "efk daemon install",
    "```",
    "",
  ].join("\n");
};
