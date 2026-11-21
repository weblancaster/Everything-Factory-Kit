// Settings › Config: schema-driven model, argv builders and the load/legacy logic. Pure: no React.
import { normalizeError, runAction, type ActionError, type Call } from "./actions";

export type SchemaKey = {
  key: string;
  template?: string;
  type: "integer" | "boolean" | "string" | "array" | string;
  enum?: string[];
  items?: string;
  min?: number;
  max?: number;
  default?: unknown;
  class: "safety" | "operational" | string;
  description?: string;
  pattern?: string;
  editable: boolean;
  approval?: boolean;
};
/** `yaml` is the raw file body read with `file_sha256` (efk with config set); the Raw tab edits it. */
export type ConfigSchema = { file: string; file_sha256: string; keys: SchemaKey[]; valid?: boolean; yaml?: string };
export type SourceRow = { key: string; value: string; source: string };
export type DiffRow = { key: string; from: unknown; to: unknown; class: string };
export type SetResult = {
  written: boolean;
  dry_run?: boolean;
  file_sha256?: string;
  from_sha256?: string;
  diff?: DiffRow[];
  operational?: number;
  safety?: number;
  pending?: number;
  error?: ActionError & { error_code?: string };
};

export type ConfigLoad =
  | { status: "ready"; schema: ConfigSchema; sources: SourceRow[]; pending: number }
  | { status: "legacy"; sources: SourceRow[] }
  | { status: "error"; error: ActionError };

export const schemaArgv = (): string[] => ["config", "schema"];
export const sourcesArgv = (): string[] => ["config", "show", "--sources"];
export const checkArgv = (): string[] => ["config", "check"];

/**
 * `config set` pairs after a literal `--`: the Tauri allowlist (`build_action`) only splits key/value
 * pairs off after it. Contract pinned by `config_set_accepts_the_exact_argv_the_ui_emits` in
 * desktop/src-tauri/src/lib.rs; change both together.
 */
export function setArgv(sha: string, edits: Record<string, string>, dryRun: boolean): string[] {
  const out = ["config", "set", "--expect-sha", sha];
  if (dryRun) out.push("--dry-run");
  out.push("--");
  for (const [k, v] of Object.entries(edits)) out.push(k, v);
  return out;
}

/** Raw YAML tab: the file body goes on stdin. */
export function setYamlArgv(sha: string, dryRun: boolean): string[] {
  const out = ["config", "set", "--yaml", "-", "--expect-sha", sha];
  if (dryRun) out.push("--dry-run");
  return out;
}

/** An efk without `config schema` (USAGE / unknown verb) is legacy: read-only values, no edit controls. */
export function isLegacyError(e: ActionError): boolean {
  return e.code === "USAGE" || /unknown (verb|subcommand|command)|flag provided but not defined/i.test(e.message);
}

export async function loadConfig(call: Call, factory: string): Promise<ConfigLoad> {
  let sources: SourceRow[] = [];
  try {
    const s = await runAction(call, factory, sourcesArgv());
    sources = Array.isArray(s) ? (s as SourceRow[]) : [];
  } catch (err) {
    return { status: "error", error: normalizeError(err) };
  }
  try {
    const schema = (await runAction(call, factory, schemaArgv())) as ConfigSchema;
    const check = (await runAction(call, factory, checkArgv()).catch(() => null)) as { pending?: number } | null;
    return { status: "ready", schema, sources, pending: check?.pending ?? 0 };
  } catch (err) {
    const e = normalizeError(err);
    return isLegacyError(e) ? { status: "legacy", sources } : { status: "error", error: e };
  }
}

/** Top-level section of a key; the screen groups fields by it in schema order. */
export const sectionOf = (key: string) => key.split(".")[0];

const SECTION_TITLE: Record<string, string> = {
  approvals: "Approvals", gates: "Gates", improve: "Improve", limits: "Limits", name: "Factory", retries: "Retries", roles: "Roles", tools: "Tools", sdlc: "Release",
};
export const sectionTitle = (s: string) => SECTION_TITLE[s] ?? s.charAt(0).toUpperCase() + s.slice(1);

export function groupKeys(keys: SchemaKey[]): { section: string; keys: SchemaKey[] }[] {
  const out: { section: string; keys: SchemaKey[] }[] = [];
  for (const k of keys) {
    const s = sectionOf(k.key);
    const g = out.find((x) => x.section === s);
    if (g) g.keys.push(k);
    else out.push({ section: s, keys: [k] });
  }
  return out;
}

/** Current text of a key: the effective value from `show --sources`, else its default. */
export function currentValue(k: SchemaKey, sources: SourceRow[]): { value: string; source: string } {
  const row = sources.find((r) => r.key === k.key);
  if (row) {
    const list = k.type === "array" ? row.value.match(/^\[(.*)\]$/) : null;
    return { value: list ? list[1].split(/[ ,]+/).filter(Boolean).join(", ") : row.value, source: row.source };
  }
  return { value: k.default === undefined ? "" : Array.isArray(k.default) ? k.default.join(", ") : String(k.default), source: "default" };
}

/** Client-side check before the dry run; the CLI stays the authority. Null = ok. */
export function fieldError(k: SchemaKey, v: string): string | null {
  if (k.type === "integer") {
    if (!/^-?\d+$/.test(v.trim())) return "Enter a whole number.";
    const n = Number(v);
    if (k.min !== undefined && n < k.min) return `Must be at least ${k.min}.`;
    if (k.max !== undefined && n > k.max) return `Must be at most ${k.max}.`;
  }
  if (k.type === "boolean" && v !== "true" && v !== "false") return "Pick true or false.";
  if (k.enum && k.enum.length > 0 && !k.enum.includes(v)) return `Pick one of ${k.enum.join(", ")}.`;
  if (k.type === "string" && v.length > 4096) return "Too long (max 4096 characters).";
  if (/[\u0000-\u001f]/.test(v)) return "Control characters are not allowed.";
  if (v.startsWith("-") && k.type !== "integer") return "Values cannot start with -.";
  if (k.pattern && v !== "" && !new RegExp(k.pattern).test(v)) return "Not a valid value for this key.";
  return null;
}

export type FieldKind = "toggle" | "select" | "number" | "list" | "text";
export function fieldKind(k: SchemaKey): FieldKind {
  if (k.type === "boolean") return "toggle";
  if (k.enum && k.enum.length > 0) return "select";
  if (k.type === "integer") return "number";
  if (k.type === "array") return "list";
  return "text";
}

/** Only edits that differ from what is loaded. */
export function changedEdits(keys: SchemaKey[], sources: SourceRow[], edits: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = edits[k.key];
    if (v !== undefined && v !== currentValue(k, sources).value) out[k.key] = v;
  }
  return out;
}

export const classLabel = (k: Pick<SchemaKey, "class" | "approval">) =>
  k.class === "safety" ? (k.approval ? "Owner decision · needs apply" : "Safety · needs apply") : "Operational · next run";

export const fmtValue = (v: unknown) => (v === null || v === undefined ? "unset" : Array.isArray(v) ? `[${v.join(", ")}]` : String(v));

/** Copy for the error codes the editor can hit; the CLI remediation is shown underneath. */
export const CONFIG_ERROR_TITLE: Record<string, string> = {
  CONFIG_CONFLICT: "The file changed since you opened it",
  CONFIG_APPLY_PENDING: "Safety changes are already waiting for approval",
  CONFIG_UNSUPPORTED_YAML: "This key can't be edited in the form",
  CONFIG_INVALID: "That value isn't valid",
  CONFIG_UNKNOWN_KEY: "Unknown key",
  CONFIG_KEY_READ_ONLY: "This key is read-only here",
};

/** A dry run either returns a diff or an embedded `error`; a thrown error is normalised. */
export function resultError(r: SetResult | null, thrown?: unknown): ActionError | null {
  if (thrown !== undefined) return normalizeError(thrown);
  if (r?.error) return normalizeError(r.error);
  return null;
}
