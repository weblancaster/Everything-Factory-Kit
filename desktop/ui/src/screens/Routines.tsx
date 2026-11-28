import { SlideOver } from "@/components/shell/SlideOver";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EmptyState } from "@/components/ds/EmptyState";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { StatusPill } from "@/components/ds/StatusPill";
import { normalizeError, runAction, type ActionError } from "@/actions";
import {
  PRESETS, RUN_LABEL, STATUS_PILL, TIERS, emptyForm, emptyTask, fmtRelative, fmtWhen, formFromShow, loadRoutines, lockScroll, machineZone,
  presetCron, producerRoles, routineAddArgv, routineEditArgv, routineFormToFile, routinePauseArgv, routinePreviewArgv, routineShowArgv,
  formZone, loadRoutinePreview, onlyNonEmpty, sendRoutineFile, toFieldError, zoneLongName, type ConfigRoles, type FieldError, type Preset, type RoutineForm, type RoutinePreview, type RoutineRow, type RoutineShow,
} from "@/routines";
import { EFK_UPDATE_COPY } from "@/efkUpdate";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ApprovalDialog, ErrorLine, QuickAction, remediationFor, type ActionsCtx } from "./NeedsYouActions";

const REMEDIATION: Record<string, string> = {
  NOT_INSTALLED: EFK_UPDATE_COPY.notInstalled,
  NOT_A_FACTORY: "Run `efk interview start` in this folder, then `efk init`.",
};

export const ROUTINES_COPY = {
  title: "Scheduled routines",
  caption: (zone: string) => `Each routine queues a plan on its schedule. Times are in your time zone (${zone}).`,
  emptyTitle: "No routines yet",
  emptyBody: "A routine queues a plan on a schedule, after you approve it once.",
  newNote: "Saved as a draft; it runs only after you approve it.",
  editNote: "Saving sends it back for your approval; it keeps its run history.",
};

const cellHead = "px-3 text-caption";
const cell = "px-3 py-3 align-top text-label text-ink";

function lastRun(r: RoutineRow, zone: string): ReactNode {
  if (r.last_skip_reason) {
    return <span>{`Skipped — ${r.last_skip_reason}`}{r.last_due_unix ? <span className="block text-caption text-ink-2">{fmtWhen(r.last_due_unix, zone)}</span> : null}</span>;
  }
  if (!r.last_plan_id) return <span className="text-ink-2">Never run</span>;
  return (
    <span>
      <span className="block font-mono text-caption">{r.last_plan_id}</span>
      <span className="text-caption text-ink-2">{r.last_run_status ? RUN_LABEL[r.last_run_status] : ""}</span>
    </span>
  );
}

export function RoutineActions({ ctx, row, onEdit }: { ctx?: ActionsCtx; row: RoutineRow; onEdit: (r: RoutineRow) => void }) {
  const [approve, setApprove] = useState(false);
  const item = { id: `routine:${row.id}`, kind: row.status === "paused" ? "routine-resume" : "routine-approve", title: `${row.status === "paused" ? "resuming" : ""} routine ${row.id}`.trim() };
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button size="sm" onClick={() => onEdit(row)}>Edit</Button>
      {ctx && row.status === "approved" && <QuickAction ctx={ctx} label="Pause" argv={routinePauseArgv(row.id)} />}
      {ctx && row.status !== "approved" && <Button size="sm" variant="primary" onClick={() => setApprove(true)}>{row.status === "paused" ? "Resume" : "Approve"}</Button>}
      {!ctx && row.status === "approved" && <Button size="sm">Pause</Button>}
      {!ctx && row.status !== "approved" && <Button size="sm" variant="primary">{row.status === "paused" ? "Resume" : "Approve"}</Button>}
      {ctx && approve && <ApprovalDialog ctx={ctx} item={item} onClose={() => setApprove(false)} />}
    </div>
  );
}

export function RoutinesTable({ rows, zone, nowMs, ctx, onEdit }: { rows: RoutineRow[]; zone: string; nowMs: number; ctx?: ActionsCtx; onEdit: (r: RoutineRow) => void }) {
  return (
    <div className="min-w-0">
      <Table className="min-w-190 border-collapse">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col" className={cellHead}>Routine</TableHead>
            <TableHead scope="col" className={cellHead}>Schedule</TableHead>
            <TableHead scope="col" className={cellHead}>Next run</TableHead>
            <TableHead scope="col" className={cellHead}>Last run</TableHead>
            <TableHead scope="col" className={cellHead}>Status</TableHead>
            <TableHead scope="col" className={cellHead}><span className="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const pill = STATUS_PILL[r.status];
            return (
              <TableRow key={r.id} data-routine={r.id} className="hover:bg-transparent">
                <TableHead scope="row" className={`${cell} text-left whitespace-normal text-ink`}>
                  <span className="block font-semibold">{r.id}</span>
                  <span className="text-caption font-normal text-ink-2">{`${r.task_count} ${r.task_count === 1 ? "task" : "tasks"} · tier ${r.tier}`}</span>
                </TableHead>
                <TableCell className={cell}>
                  <span className="block">{r.text ?? r.schedule}</span>
                  <code className="font-mono text-caption text-ink-2">{r.schedule}</code>
                </TableCell>
                <TableCell className={cell}>
                  {r.status === "approved" && r.next_unix ? (
                    <span><span className="block">{fmtWhen(r.next_unix, zone)}</span><span className="text-caption text-ink-2">{fmtRelative(r.next_unix, nowMs)}</span></span>
                  ) : "—"}
                </TableCell>
                <TableCell className={cell}>{lastRun(r, zone)}</TableCell>
                <TableCell className={cell}><StatusPill status={pill.status} label={pill.label} /></TableCell>
                <TableCell className={cell}><RoutineActions ctx={ctx} row={r} onEdit={onEdit} /></TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

export type RoutinesViewProps = {
  rows?: RoutineRow[];
  error?: ActionError | null;
  loading?: boolean;
  stale?: boolean;
  staleMinutes?: number;
  zone?: string;
  nowMs?: number;
  nav?: ReactNode;
  tabs?: ReactNode;
  controls?: ReactNode;
  actions?: ActionsCtx;
  onNew?: () => void;
  onEdit?: (r: RoutineRow) => void;
  onRetry?: () => void;
  /** The open sheet, rendered by the screen. */
  sheet?: ReactNode;
};

/** Pure Routines view: every state (loading, error, empty, stale, list) is a function of these props. */
export function RoutinesView(p: RoutinesViewProps) {
  const zone = p.zone ?? "UTC";
  const newButton = (
    <Button variant="primary" onClick={p.onNew}>
      <Plus aria-hidden="true" className="stroke-icon size-4" />
      New routine
    </Button>
  );
  let body: ReactNode;
  if (!p.rows && p.error) {
    body = <EmptyState tone="error" title={`Couldn't read the routines. ${p.error.code}`} description={p.error.remediation ?? REMEDIATION[p.error.code] ?? p.error.message} action={p.onRetry && <Button size="sm" onClick={p.onRetry}>Retry</Button>} />;
  } else if (!p.rows) {
    body = (
      <ul aria-busy="true" className="m-0 flex flex-col gap-2 p-0">
        {Array.from({ length: 3 }, (_, i) => <li key={i} data-skeleton className="skeleton h-14 list-none rounded-md bg-panel" />)}
      </ul>
    );
  } else if (p.rows.length === 0) {
    body = <EmptyState title={ROUTINES_COPY.emptyTitle} description={ROUTINES_COPY.emptyBody} action={<Button size="sm" variant="primary" onClick={p.onNew}>+ New routine</Button>} />;
  } else {
    body = <RoutinesTable rows={p.rows} zone={zone} nowMs={p.nowMs ?? Date.now()} ctx={p.actions} onEdit={p.onEdit ?? (() => undefined)} />;
  }
  return (
    <main className="flex min-h-screen min-w-0 flex-col gap-6 bg-canvas p-6 text-ink">
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          {p.nav}
          <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">Routines</h1>
          {p.tabs}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {p.stale && <Badge tone="warn" dot>{p.staleMinutes ? `Stale · updated ${p.staleMinutes} min ago` : "Stale · updated just now"}</Badge>}
          {p.controls}
          {newButton}
        </div>
      </header>
      <Panel title={ROUTINES_COPY.title} subtitle={ROUTINES_COPY.caption(zoneLongName(zone))}>{body}</Panel>
      {p.sheet}
    </main>
  );
}

// ---- side sheet ----

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function Field({ label, htmlFor, error, children }: { label: string; htmlFor: string; error?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={htmlFor} className="font-medium">{label}</Label>
      {children}
      {error && <p id={`${htmlFor}-error`} role="alert" className="m-0 text-caption text-bad-ink">{error}</p>}
    </div>
  );
}

export type SheetProps = {
  mode: "new" | "edit";
  form: RoutineForm;
  roles: string[];
  zone: string;
  preview?: RoutinePreview | null;
  previewError?: string | null;
  error?: FieldError | null;
  saving?: boolean;
  onChange?: (f: RoutineForm) => void;
  onCancel?: () => void;
  onSave?: () => void;
};

/** Right-edge sheet: 480 px, own scroll, page scroll locked by the screen while it is mounted. */
export function RoutineSheetView({ mode, form, roles, zone, preview, previewError, error, saving, onChange, onCancel, onSave }: SheetProps) {
  const set = (patch: Partial<RoutineForm>) => onChange?.({ ...form, ...patch });
  const setTask = (i: number, patch: Partial<RoutineForm["tasks"][number]>) => set({ tasks: form.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)) });
  const edit = mode === "edit";
  const [preset, setPreset] = useState<Preset>("custom");
  const [parts, setParts] = useState({ minute: 0, hour: 9, dow: 1, dom: 1 });
  const apply = (p: Preset, v = parts) => { setPreset(p); if (p !== "custom") set({ cron: presetCron(p, v) }); };
  const part = (patch: Partial<typeof parts>) => { const v = { ...parts, ...patch }; setParts(v); if (preset !== "custom") set({ cron: presetCron(preset, v) }); };
  const err = (f: FieldError["field"]) => (error?.field === f ? error.message : undefined);
  const hhmm = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
  return (
    <SlideOver
      labelId="routine-sheet-title"
      title={edit ? "Edit routine" : "New routine"}
      onClose={() => onCancel?.()}
      footer={
        <>
          <p className="m-0 text-caption text-ink-2">{edit ? ROUTINES_COPY.editNote : ROUTINES_COPY.newNote}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={onCancel}>Cancel</Button>
            <Button variant="primary" loading={saving} onClick={onSave}>{edit ? "Save changes" : "Create draft"}</Button>
          </div>
        </>
      }
    >
        <Field label="Name" htmlFor="routine-id" error={err("id")}>
          <Input id="routine-id" value={form.id} readOnly={edit} disabled={edit} aria-invalid={err("id") ? true : undefined} aria-describedby={err("id") ? "routine-id-error" : undefined} onChange={(e) => set({ id: e.target.value })} />
        </Field>
        <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
          <legend className="mb-1 text-label font-medium text-ink">Schedule</legend>
          <ToggleGroup type="single" aria-label="Schedule presets" value={preset} onValueChange={onlyNonEmpty((v) => apply(v as Preset))}>
            {PRESETS.map((p) => <ToggleGroupItem key={p.id} value={p.id} className="font-medium">{p.label}</ToggleGroupItem>)}
          </ToggleGroup>
          {preset === "custom" ? (
            <Field label="Cron expression" htmlFor="routine-cron" error={err("schedule")}>
              <Input id="routine-cron" className="font-mono" value={form.cron} aria-invalid={err("schedule") ? true : undefined} aria-describedby={err("schedule") ? "routine-cron-error" : undefined} onChange={(e) => set({ cron: e.target.value })} />
            </Field>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              {preset === "weekly" && (
                <Field label="Day" htmlFor="routine-dow"><NativeSelect id="routine-dow" value={parts.dow} onChange={(e) => part({ dow: Number(e.target.value) })}>{DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</NativeSelect></Field>
              )}
              {preset === "monthly" && (
                <Field label="Day of month" htmlFor="routine-dom"><NativeSelect id="routine-dom" value={parts.dom} onChange={(e) => part({ dom: Number(e.target.value) })}>{Array.from({ length: 28 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}</NativeSelect></Field>
              )}
              {preset === "hourly" ? (
                <Field label="Minute" htmlFor="routine-minute"><Input id="routine-minute" type="number" min={0} max={59} value={parts.minute} onChange={(e) => part({ minute: Math.min(59, Math.max(0, Number(e.target.value) || 0)) })} /></Field>
              ) : (
                <Field label="Time" htmlFor="routine-time"><Input id="routine-time" type="time" value={hhmm} onChange={(e) => { const [h, m] = e.target.value.split(":").map(Number); part({ hour: h || 0, minute: m || 0 }); }} /></Field>
              )}
              {err("schedule") && <p role="alert" className="m-0 w-full text-caption text-bad-ink">{err("schedule")}</p>}
            </div>
          )}
          <div aria-live="polite" data-preview className="flex flex-col gap-1 rounded-md bg-panel p-3 text-label">
            {previewError ? <span className="text-bad-ink">{previewError}</span> : preview ? (
              <span className="font-medium">{`${preview.text} · ${form.cron}`}</span>
            ) : <span className="text-ink-2">Checking the schedule…</span>}
            {/* The zone's name on the first run's date, so a run after a DST change names its own offset. */}
            {!previewError && <span className="text-caption text-ink-2">{`Times in ${zoneLongName(zone, preview?.next[0] ? new Date(preview.next[0]) : undefined)}`}</span>}
            {!previewError && preview && (
              <ul aria-label="Next runs" className="m-0 flex list-none flex-col gap-0.5 p-0 text-ink-2">
                {preview.next.map((n) => <li key={n}>{fmtWhen(Math.floor(Date.parse(n) / 1000), zone)}</li>)}
              </ul>
            )}
          </div>
        </fieldset>
        <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
          <legend className="mb-1 text-label font-medium text-ink">Merge rule</legend>
          <ToggleGroup type="single" aria-label="Merge rule" value={form.tier} onValueChange={onlyNonEmpty((v) => set({ tier: v as typeof form.tier }))} className="inline-flex gap-1 self-start rounded-pill bg-panel p-1">
            {TIERS.map((t) => <ToggleGroupItem key={t} value={t} className="border-0 bg-transparent px-4 font-medium text-ink-2 hover:bg-transparent hover:text-ink data-[state=on]:bg-card data-[state=on]:text-ink data-[state=on]:shadow-1">{t}</ToggleGroupItem>)}
          </ToggleGroup>
        </fieldset>
        <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
          <legend className="mb-1 text-label font-medium text-ink">Tasks</legend>
          {form.tasks.map((t, i) => (
            <div key={i} data-task className="flex flex-col gap-2 rounded-md border border-line p-3">
              <div className="grid grid-cols-2 gap-2">
                <Field label="Task id" htmlFor={`task-id-${i}`}><Input id={`task-id-${i}`} value={t.id} onChange={(e) => setTask(i, { id: e.target.value })} /></Field>
                <Field label="Role" htmlFor={`task-role-${i}`}>
                  <NativeSelect id={`task-role-${i}`} value={t.role} onChange={(e) => setTask(i, { role: e.target.value })}>
                    {t.role === "" && <option value="">Choose a role</option>}
                    {roles.map((r) => <option key={r} value={r}>{r}</option>)}
                  </NativeSelect>
                </Field>
              </div>
              <Field label="Description" htmlFor={`task-desc-${i}`}><Textarea id={`task-desc-${i}`} rows={3} value={t.description} onChange={(e) => setTask(i, { description: e.target.value })} /></Field>
              <Field label="After (optional)" htmlFor={`task-after-${i}`}>
                <NativeSelect id={`task-after-${i}`} value={t.after} onChange={(e) => setTask(i, { after: e.target.value })}>
                  <option value="">Nothing</option>
                  {form.tasks.filter((o, j) => j !== i && o.id.trim()).map((o) => <option key={o.id} value={o.id}>{o.id}</option>)}
                </NativeSelect>
              </Field>
              {form.tasks.length > 1 && <div><Button size="sm" variant="destructive-outline" onClick={() => set({ tasks: form.tasks.filter((_, j) => j !== i) })}>{`Remove task ${t.id || i + 1}`}</Button></div>}
            </div>
          ))}
          {err("tasks") && <p role="alert" className="m-0 text-caption text-bad-ink">{err("tasks")}</p>}
          <div><Button size="sm" variant="destructive-outline" onClick={() => set({ tasks: [...form.tasks, emptyTask(roles[0] ?? "")] })}>+ Add task</Button></div>
        </fieldset>
        {err("form") && <p role="alert" className="m-0 text-caption text-bad-ink">{err("form")}</p>}
    </SlideOver>
  );
}

/** Stateful sheet: previews through the CLI, saves via stdin, locks page scroll while mounted. */
export function RoutineSheet({ ctx, mode, initial, roles, zone, onClose }: { ctx: ActionsCtx; mode: "new" | "edit"; initial: RoutineForm; roles: string[]; zone: string; onClose: () => void }) {
  const [form, setForm] = useState(initial);
  const [preview, setPreview] = useState<RoutinePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [error, setError] = useState<FieldError | null>(null);
  const [saving, setSaving] = useState(false);
  // An edit previews and saves in the routine's own zone; a new routine in the machine's.
  const formTz = formZone(form, zone);
  useEffect(() => lockScroll(), []);
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    setPreview(null);
    setPreviewError(null);
    const t = setTimeout(() => {
      loadRoutinePreview(ctx.call, ctx.factory, form, zone)
        .then((v) => { if (mine === seq.current) setPreview(v as RoutinePreview); })
        .catch((e) => { if (mine === seq.current) setPreviewError(remediationFor(normalizeError(e))); });
    }, 250);
    return () => clearTimeout(t);
  }, [form.cron, formTz, ctx.call, ctx.factory]);
  async function save() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await sendRoutineFile(ctx.call, ctx.factory, mode === "edit" ? routineEditArgv(form.id) : routineAddArgv(), routineFormToFile(form, zone));
      try { await ctx.onDone(); } catch { /* the next poll refetches */ }
      onClose();
    } catch (e) {
      setError(toFieldError(e));
      setSaving(false);
    }
  }
  return (
    <>
      <div aria-hidden="true" data-scrim className="fixed inset-0 z-40 bg-ink/40" onClick={onClose} />
      <RoutineSheetView mode={mode} form={form} roles={roles} zone={formTz} preview={preview} previewError={previewError} error={error} saving={saving} onChange={setForm} onCancel={onClose} onSave={() => void save()} />
    </>
  );
}

/** Live Routines tab: list, config roles, sheet. */
export function LiveRoutines({ ctx, nav, tabs, controls }: { ctx: ActionsCtx; nav?: ReactNode; tabs?: ReactNode; controls?: ReactNode }) {
  const zone = useMemo(machineZone, []);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  const list = useQuery({ queryKey: ["routines", ctx.factory], queryFn: () => loadRoutines(ctx.call, ctx.factory), refetchInterval: 15000 });
  const cfg = useQuery({ queryKey: ["config-roles", ctx.factory], queryFn: () => runAction(ctx.call, ctx.factory, ["config", "show"]) as Promise<{ roles?: ConfigRoles }> });
  const roles = producerRoles(cfg.data?.roles);
  const [sheet, setSheet] = useState<{ mode: "new" | "edit"; initial: RoutineForm } | null>(null);
  const [opening, setOpening] = useState<ActionError | null>(null);
  const refetch = list.refetch;
  const actions = useMemo<ActionsCtx>(() => ({ ...ctx, onDone: async () => { await ctx.onDone(); await refetch(); } }), [ctx, refetch]);
  async function edit(r: RoutineRow) {
    setOpening(null);
    try {
      const show = (await runAction(ctx.call, ctx.factory, routineShowArgv(r.id))) as RoutineShow;
      setSheet({ mode: "edit", initial: formFromShow(show) });
    } catch (e) {
      setOpening(normalizeError(e));
    }
  }
  const stale = list.isError && !!list.data;
  return (
    <>
      <RoutinesView
        rows={list.data}
        error={list.error ? normalizeError(list.error) : null}
        loading={list.isPending}
        stale={stale}
        zone={zone}
        nowMs={now}
        nav={nav}
        tabs={tabs}
        controls={controls}
        actions={actions}
        onNew={() => setSheet({ mode: "new", initial: emptyForm(roles[0] ?? "") })}
        onEdit={(r) => void edit(r)}
        onRetry={() => void list.refetch()}
        sheet={
          <>
            {opening && <div className="px-6"><ErrorLine error={opening} /></div>}
            {cfg.isPending && sheet && <Spinner size="sm" label="Loading roles" />}
            {sheet && <RoutineSheet ctx={actions} mode={sheet.mode} initial={sheet.initial} roles={roles} zone={zone} onClose={() => setSheet(null)} />}
          </>
        }
      />
    </>
  );
}
