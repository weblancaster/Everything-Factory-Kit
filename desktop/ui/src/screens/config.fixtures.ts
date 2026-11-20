// Browser preview fixtures for Settings › Config: `#settings?state=edit|review|pending|conflict|invalid|legacy|loading|raw`.
import type { ConfigLoad, ConfigSchema, SourceRow } from "@/config";
import type { ConfigViewProps } from "./Config";

export const SCHEMA: ConfigSchema = {
  file: ".factory/efk.yaml",
  file_sha256: "59e2b0f4e5323982bce1fcc9930fb357064f4e2ff24a042e3dff4198d41ce737",
  valid: true,
  yaml: "# Everything Factory Kit\nname: everything-factory-kit\nlimits:\n  max_workers: 4 # keep low on laptops\nroles:\n  engineer:\n    model: github-copilot/claude-sonnet-5.5\n  reviewer:\n    model: github-copilot/gpt-5.6-sol\n",
  keys: [
    { key: "name", type: "string", class: "operational", description: "Display name of the factory.", editable: true },
    { key: "limits.max_workers", type: "integer", min: 1, default: 1, class: "operational", description: "Workers that run tasks at the same time.", editable: true },
    { key: "limits.max_concurrent_gates", type: "integer", min: 1, default: 1, class: "operational", description: "Gate commands that run at the same time.", editable: true },
    { key: "limits.min_free_disk_mb", type: "integer", min: 0, default: 2048, class: "operational", description: "Pause new runs below this free disk.", editable: true },
    { key: "retries.backoff", type: "string", default: "30s", class: "operational", description: "Wait between retries of a failed run.", editable: true },
    { key: "roles.engineer.model", type: "string", class: "operational", description: "Model the engineer role runs.", editable: true },
    { key: "roles.reviewer.model", type: "string", class: "safety", description: "Model the reviewer role runs (a checker).", editable: true },
    { key: "approvals.self_approve.irreversible", type: "boolean", default: false, class: "safety", description: "Agents may self-approve irreversible effects.", editable: true, approval: true },
    { key: "gates.baseline_red", type: "string", enum: ["block", "warn"], default: "block", class: "safety", description: "What a red baseline gate does.", editable: true },
    { key: "sdlc.base_branches", type: "array", items: "string", default: ["main"], class: "safety", description: "Branches PRs may target.", editable: true },
  ],
};

export const SOURCES: SourceRow[] = [
  { key: "name", value: "everything-factory-kit", source: "file" },
  { key: "limits.max_workers", value: "4", source: "file" },
  { key: "limits.max_concurrent_gates", value: "1", source: "default" },
  { key: "limits.min_free_disk_mb", value: "2048", source: "default" },
  { key: "retries.backoff", value: "30s", source: "default" },
  { key: "roles.engineer.model", value: "github-copilot/claude-sonnet-5.5", source: "file" },
  { key: "roles.reviewer.model", value: "github-copilot/gpt-5.6-sol", source: "applied" },
  { key: "approvals.self_approve.irreversible", value: "false", source: "default" },
  { key: "gates.baseline_red", value: "block", source: "default" },
  { key: "sdlc.base_branches", value: "[main]", source: "default" },
];

const READY: ConfigLoad = { status: "ready", schema: SCHEMA, sources: SOURCES, pending: 0 };

export function previewConfig(state: string): Omit<ConfigViewProps, "factoryId"> {
  const base: Omit<ConfigViewProps, "factoryId"> = { load: READY, edits: {}, phase: { kind: "editing" }, pendingDiff: [], tab: "form" };
  switch (state) {
    case "loading": return { ...base, load: { status: "loading" } };
    case "legacy": return { ...base, load: { status: "legacy", sources: SOURCES } };
    case "raw": return { ...base, tab: "raw", raw: SCHEMA.yaml };
    case "review": return { ...base, edits: { "limits.max_workers": "6", "roles.reviewer.model": "github-copilot/claude-opus-5" }, phase: { kind: "review", diff: [
      { key: "limits.max_workers", from: 4, to: 6, class: "operational" },
      { key: "roles.reviewer.model", from: "github-copilot/gpt-5.6-sol", to: "github-copilot/claude-opus-5", class: "safety" },
    ] } };
    case "pending": return { ...base, phase: { kind: "saved", diff: [{ key: "limits.max_workers", from: 4, to: 6, class: "operational" }] }, preexisting: ["roles.reviewer.harness"], pendingDiff: [
      { path: "roles.reviewer.model", from: "github-copilot/gpt-5.6-sol", to: "github-copilot/claude-opus-5" },
      { path: "roles.reviewer.harness", from: "codex", to: "pi" },
    ] };
    case "conflict": return { ...base, edits: { "limits.max_workers": "6" }, phase: { kind: "error", error: { code: "CONFIG_CONFLICT", message: ".factory/efk.yaml changed since it was loaded", remediation: "Reload (`efk config schema --json` for the new file_sha256), re-make the edit and retry; nothing was written." } } };
    case "invalid": return { ...base, edits: { "limits.max_workers": "0", "retries.backoff": "soon" }, phase: { kind: "error", error: { code: "CONFIG_INVALID", message: "retries.backoff: \"soon\" is not a duration", remediation: "Fix every listed file:line problem in the config, then run `efk config check`." } } };
    case "applypending": return { ...base, edits: { "roles.reviewer.model": "github-copilot/claude-opus-5" }, phase: { kind: "error", error: { code: "CONFIG_APPLY_PENDING", message: "2 safety changes are already waiting for approval", remediation: "Approve or revert the pending changes (efk apply) first; operational keys can still be saved." } } };
    default: return { ...base, edits: { "limits.max_workers": "6" } };
  }
}
