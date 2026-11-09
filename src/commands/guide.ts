import { embeddedCheckTemplate, embeddedDraftTemplate, embeddedGuide, embeddedPlanTemplate } from "../embedded";
import { COMMANDS } from "./registry";
import { ERROR_CODES } from "../errors";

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
    "- `--by-chat` is only for factories set to chat approval.",
    "- Workers never approve plans or releases.",
  ].join("\n");
}

export const guide = (opts: { reference?: boolean; draftTemplate?: boolean; checkTemplate?: boolean; planTemplate?: boolean } = {}): string => {
  if (opts.reference) return renderReference();
  if (opts.draftTemplate) return embeddedDraftTemplate();
  if (opts.checkTemplate) return embeddedCheckTemplate();
  if (opts.planTemplate) return embeddedPlanTemplate();
  return embeddedGuide();
};
