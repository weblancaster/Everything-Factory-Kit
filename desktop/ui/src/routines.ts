// Routines: argv for the Rust allowlist, the form -> routine file mapping, error mapping, role
// eligibility, zone-aware formatting and the sheet scroll lock. Pure: no React. Cron previews and
// next runs come from `efk routine preview`; nothing here parses or evaluates cron.
import { normalizeError, runAction, type ActionError, type Call } from "./actions";

export type RoutineStatus = "draft" | "approved" | "paused";
export type RoutineRow = {
  id: string;
  status: RoutineStatus;
  schedule: string;
  timezone: string;
  tier: string;
  task_count: number;
  text?: string;
  next_unix: number | null;
  last_due_unix: number | null;
  last_plan_id: string | null;
  last_run_status: "running" | "released" | "blocked" | "cancelled" | null;
  last_skip_reason: string | null;
};
export type RoutineTask = { id: string; role?: string; description?: string; depends_on?: string[]; workflow?: string };
export type RoutineShow = RoutineRow & { tasks?: RoutineTask[]; title?: string; context?: string };
export type RoutinePreview = { text: string; next: string[] };

export const TIERS = ["AUTO", "REVIEWED", "HUMAN"] as const;
export type Tier = (typeof TIERS)[number];

// ---- argv ----
export const routineListArgv = (): string[] => ["routine", "list"];
export const routineShowArgv = (id: string): string[] => ["routine", "show", id];
export const routinePreviewArgv = (schedule: string, zone?: string): string[] =>
  zone ? ["routine", "preview", "--schedule", schedule, "--timezone", zone] : ["routine", "preview", "--schedule", schedule];
export const routinePauseArgv = (id: string): string[] => ["routine", "pause", id];
export const routineAddArgv = (): string[] => ["routine", "add", "--file", "-"];
export const routineEditArgv = (id: string): string[] => ["routine", "edit", id, "--file", "-"];
/** Approve a draft or resume a paused routine; `--via app` is added in Rust. */
export const routineDecideArgv = (id: string, status: string, token: string): string[] => [
  "routine", status === "paused" ? "resume" : "approve", id, "--confirm", token,
];

/** Sends a routine file body on stdin (never a path). */
export const sendRoutineFile = (call: Call, factory: string, argv: string[], body: string) =>
  runAction(call, factory, argv, body);

export async function loadRoutines(call: Call, factory: string): Promise<RoutineRow[]> {
  const rows = await runAction(call, factory, routineListArgv());
  return Array.isArray(rows) ? (rows as RoutineRow[]) : [];
}

// ---- roles ----
export type ConfigRoles = Record<string, { stage?: string }>;

/** Producer-eligible roles: stage PRODUCE or the legacy empty stage (the rule `routine add` applies). */
export function producerRoles(roles: ConfigRoles | null | undefined): string[] {
  return Object.entries(roles ?? {})
    .filter(([, r]) => !r?.stage || r.stage === "PRODUCE")
    .map(([name]) => name)
    .sort();
}

// ---- form ----
/** A task row of the form. `workflow` and `extraDependsOn` (its dependencies after the first, the
 * form's "After") are not shown; they ride on the row, so renaming the task keeps them. */
export type TaskForm = { id: string; role: string; description: string; after: string; workflow?: string; extraDependsOn?: string[] };
/** What an edit keeps but the form does not show: the routine's title, context and time zone, and
 * the workflow every task shares (a task added in the form gets it). */
export type RoutineBase = {
  title?: string;
  context?: string;
  timezone?: string;
  workflow?: string;
};
export type RoutineForm = { id: string; cron: string; tier: Tier; tasks: TaskForm[]; base?: RoutineBase };

/** The zone a form's times are in: the routine's own for an edit, else the machine's. */
export const formZone = (form: RoutineForm, machine: string): string => form.base?.timezone || machine;

export const emptyTask = (role = ""): TaskForm => ({ id: "", role, description: "", after: "" });
export const emptyForm = (role = ""): RoutineForm => ({ id: "", cron: "0 9 * * *", tier: "AUTO", tasks: [emptyTask(role)] });

export function formFromShow(s: RoutineShow): RoutineForm {
  const tier = (TIERS as readonly string[]).includes(s.tier) ? (s.tier as Tier) : "AUTO";
  const tasks = s.tasks ?? [];
  const workflows = new Set(tasks.map((t) => t.workflow ?? ""));
  const [only] = workflows;
  const base: RoutineBase = {
    ...(s.title ? { title: s.title } : {}),
    ...(s.context ? { context: s.context } : {}),
    ...(s.timezone ? { timezone: s.timezone } : {}),
    ...(workflows.size === 1 && only ? { workflow: only } : {}),
  };
  return {
    id: s.id,
    cron: s.schedule,
    tier,
    tasks: tasks.map((t) => ({
      id: t.id, role: t.role ?? "", description: t.description ?? "", after: t.depends_on?.[0] ?? "",
      ...(t.workflow ? { workflow: t.workflow } : {}),
      extraDependsOn: (t.depends_on ?? []).slice(1),
    })),
    base,
  };
}

/** The sheet's preview call: an edit previews in the routine's own zone, a new routine in the machine's. */
export const sheetPreviewArgv = (form: RoutineForm, machine: string): string[] => routinePreviewArgv(form.cron.trim(), formZone(form, machine));
/** The sheet's preview request (the effect calls only this). */
export const loadRoutinePreview = (call: Call, factory: string, form: RoutineForm, machine: string) =>
  runAction(call, factory, sheetPreviewArgv(form, machine));

/** The routine file body (JSON is valid YAML, which the CLI parses). An edit keeps what `base` holds,
 * including the routine's own zone (`machine` is used only for a new routine); a task's dependencies
 * are its After, then its hidden ones, each once, never itself. A dependency on a task that is no
 * longer in the form (deleted or renamed) is kept, so `routine edit` refuses the save and names it. */
export function routineFormToFile(form: RoutineForm, machine: string): string {
  const base = form.base;
  return JSON.stringify({
    id: form.id.trim(),
    schedule: form.cron.trim(),
    timezone: formZone(form, machine),
    tier: form.tier,
    tasks: form.tasks.map((t) => {
      const id = t.id.trim();
      const deps = [...new Set([t.after, ...(t.extraDependsOn ?? [])].map((d) => d.trim()))].filter((d) => d && d !== id);
      const workflow = t.workflow ?? base?.workflow;
      return {
        id,
        ...(t.role ? { role: t.role } : {}),
        ...(t.description.trim() ? { description: t.description.trim() } : {}),
        ...(deps.length ? { depends_on: deps } : {}),
        ...(workflow ? { workflow } : {}),
      };
    }),
    ...(base?.title ? { title: base.title } : {}),
    ...(base?.context ? { context: base.context } : {}),
  });
}

export type FieldError = { field: "id" | "schedule" | "tasks" | "form"; message: string };

/** Maps a CLI error to the field it belongs to; ROUTINE_INVALID about the id goes to the id field. */
export function parseRoutineError(code: string, message = ""): FieldError {
  switch (code) {
    case "SCHEDULE_INVALID": return { field: "schedule", message: message || "That schedule isn't valid." };
    case "ROUTINE_EXISTS": return { field: "id", message: "A routine with this name already exists." };
    case "ROUTINE_INVALID": return { field: /routine id/i.test(message) ? "id" : "tasks", message: message || "Check the routine's tasks." };
    default: return { field: "form", message: message || "The routine couldn't be saved." };
  }
}

/** A refused save, mapped to its field. For the field codes the CLI's message names the problem (the
 * missing task, the bad cron), so it wins over the generic remediation; other codes show the remediation. */
export const toFieldError = (err: unknown): FieldError => {
  const e: ActionError = normalizeError(err);
  const own = e.code === "ROUTINE_INVALID" || e.code === "SCHEDULE_INVALID";
  return parseRoutineError(e.code, own ? e.message || e.remediation : e.remediation ?? e.message);
};

// ---- schedule presets (build a cron string; the CLI previews and validates it) ----
export type Preset = "hourly" | "daily" | "weekly" | "monthly" | "custom";
export const PRESETS: { id: Preset; label: string }[] = [
  { id: "hourly", label: "Hourly" }, { id: "daily", label: "Daily" }, { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" }, { id: "custom", label: "Custom cron" },
];
export type PresetParts = { minute: number; hour: number; dow: number; dom: number };
export function presetCron(p: Exclude<Preset, "custom">, v: PresetParts): string {
  switch (p) {
    case "hourly": return `${v.minute} * * * *`;
    case "daily": return `${v.minute} ${v.hour} * * *`;
    case "weekly": return `${v.minute} ${v.hour} * * ${v.dow}`;
    default: return `${v.minute} ${v.hour} ${v.dom} * *`;
  }
}

// ---- zones and times ----
export const machineZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** "Pacific Standard Time" for an IANA zone. */
export function zoneLongName(zone: string, at = new Date()): string {
  try {
    return Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "long" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? zone;
  } catch {
    return zone;
  }
}

/** "Mon 23 Nov, 09:00" in the zone. */
export function fmtWhen(unix: number, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(unix * 1000)).map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour}:${parts.minute}`;
}

/** "in 4 days" / "in 3 hours" / "in 12 minutes". */
export function fmtRelative(unix: number, nowMs: number): string {
  const s = Math.round((unix * 1000 - nowMs) / 1000);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "always" });
  const abs = Math.abs(s);
  if (abs >= 86400) return rtf.format(Math.round(s / 86400), "day");
  if (abs >= 3600) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 60), "minute");
}

export const RUN_LABEL: Record<NonNullable<RoutineRow["last_run_status"]>, string> = {
  running: "Running", released: "Released", blocked: "Blocked", cancelled: "Cancelled",
};
export const STATUS_PILL: Record<RoutineStatus, { status: "ok" | "human" | "warn"; label: string }> = {
  approved: { status: "ok", label: "Active" },
  draft: { status: "human", label: "Needs approval" },
  paused: { status: "warn", label: "Paused" },
};

// ---- sheet scroll lock ----
type Lockable = { body: { style: { overflow: string } } };

/** Hides page scroll while the sheet is open; the returned function restores the previous value. */
export function lockScroll(doc: Lockable = document): () => void {
  const prev = doc.body.style.overflow;
  doc.body.style.overflow = "hidden";
  return () => { doc.body.style.overflow = prev; };
}

/** Toggle groups cannot be emptied: Radix reports "" when the pressed item is clicked again; keep the previous value. */
export function onlyNonEmpty(set: (v: string) => void): (v: string) => void {
  return (v) => { if (v) set(v); };
}
