import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import { fmtStarted, runUsageText, type PlanFinding, type PlanReview, type PlanShow, type PlanTask, type TaskLog, type TaskPlan, type TaskShow } from "@/actions";
import { recentStatus } from "./Overview";
import { ErrorLine } from "./NeedsYouActions";
import { CachedGates, type Load } from "./TaskActions";

/** Collapsible panel section; the header is the toggle (aria-expanded). */
export function Section({ title, defaultOpen = true, children }: { title: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section aria-label={title} className="flex flex-col gap-2 border-b border-line pb-4 last:border-b-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-label font-semibold text-ink">
        <span className="min-w-0 truncate">{title}</span>
        <ChevronDown aria-hidden="true" className={`stroke-icon size-4 shrink-0 text-ink-2 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
      </button>
      {open && children}
    </section>
  );
}

const Muted = ({ children }: { children: ReactNode }) => <p className="m-0 text-label text-ink-2">{children}</p>;
const Loading = ({ what }: { what: string }) => <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />{`Loading ${what}`}</p>;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const reviewLine = (r?: PlanReview) => (r ? `${r.verdict ?? "none"} · ${plural(r.blocker_count ?? 0, "blocker")} · ${plural(r.note_count ?? 0, "note")}` : "No review yet");
/** Live state of a plan task; absent = not on the board yet. Never invented. */
const taskState = (s?: string) => (s ? recentStatus(s).label : "Not queued");

function PlanTaskList({ planId, list, states, current }: { planId: string; list: PlanTask[]; states?: Record<string, string>; current?: string }) {
  return (
    <ol aria-label="Plan tasks" className="m-0 flex flex-col gap-2 p-0">
      {list.map((t) => {
        const full = `${planId}.${t.id}`;
        const me = full === current;
        return (
          <li key={t.id} aria-current={me ? "true" : undefined} className={`flex list-none flex-col gap-1 rounded-md border p-3 ${me ? "border-accent bg-accent-fill" : "border-line"}`}>
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="min-w-0 truncate text-label font-medium text-ink">{full}</span>
              <Badge tone={states?.[t.id] ? recentStatus(states[t.id]).status : "neutral"}>{taskState(states?.[t.id])}</Badge>
            </div>
            {t.description && <p className="m-0 line-clamp-3 whitespace-pre-wrap break-words text-label text-ink-2">{t.description}</p>}
            {(t.role || t.depends_on?.length) && <p className="m-0 text-caption text-ink-2">{[t.role, t.depends_on?.length ? `after ${t.depends_on.join(", ")}` : ""].filter(Boolean).join(" · ")}</p>}
          </li>
        );
      })}
    </ol>
  );
}

const Findings = ({ label, items }: { label: string; items: PlanFinding[] }) => (
  <ul aria-label={label} className="m-0 flex flex-col gap-2 p-0">
    {items.map((f) => <li key={f.id} className="list-none break-words text-label text-ink"><span className="font-medium">{`${f.id} · `}</span>{f.text}</li>)}
  </ul>
);

/** Full task view: description, plan (siblings), dependencies, runs, result, worker log (closed). */
export function TaskFull({ show, log, onOpenPlan, selectedRun, onSelectRun }: {
  show: Load<TaskShow>;
  log: Load<TaskLog>;
  onOpenPlan: (planId: string) => void;
  selectedRun?: string;
  onSelectRun?: (runId: string) => void;
}) {
  if (show.status === "loading") return <Loading what="task" />;
  if (show.status === "error") return <ErrorLine error={show.error} />;
  const t = show.data;
  const st = recentStatus(t.status);
  const p = t.plan;
  const mine = p?.task_list?.find((x) => `${p.id}.${x.id}` === t.id);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={st.status}>{st.label}</Badge>
        <span className="text-label text-ink-2">{`attempt ${t.attempt}`}</span>
      </div>
      {t.last_error && <p className="m-0 break-words text-label text-bad-ink">{`Last error · ${t.last_error}`}</p>}
      {mine?.description && <Section title="Description"><p className="m-0 whitespace-pre-wrap break-words text-label text-ink">{mine.description}</p></Section>}
      <Section title={p ? `Plan · ${p.title || p.id}` : "Plan"}>
        {p ? (
          <>
            <Muted>{[p.status, p.tier, reviewLine(p.review)].filter(Boolean).join(" · ")}</Muted>
            {p.context && <p className="m-0 whitespace-pre-wrap break-words text-label text-ink">{p.context}</p>}
            {p.task_list && <PlanTaskList planId={p.id} list={p.task_list} states={p.tasks} current={t.id} />}
            <div><Button size="sm" variant="secondary" onClick={() => onOpenPlan(p.id)}>Open plan</Button></div>
          </>
        ) : <Muted>Not part of a plan (or this efk does not report plans).</Muted>}
      </Section>
      {mine && (
        <Section title="Dependencies">
          {mine.depends_on?.length ? <ul className="m-0 flex flex-col gap-1 p-0">{mine.depends_on.map((d) => <li key={d} className="list-none text-label text-ink">{d}</li>)}</ul> : <Muted>None</Muted>}
        </Section>
      )}
      <Section title="Runs">
        {t.runs.length === 0 ? <Muted>No runs yet.</Muted> : (
          <ul className="m-0 flex flex-col gap-1 p-0">
            {t.runs.map((r) => (
              <li key={r.run_id} className="list-none text-label text-ink">
                <button type="button" aria-pressed={selectedRun === r.run_id} onClick={() => onSelectRun?.(r.run_id)} className="cursor-pointer break-words border-0 bg-transparent p-0 text-left text-label text-ink underline-offset-2 hover:underline">
                  {[r.run_id, fmtStarted(r.started_at), r.outcome, r.model, runUsageText(r)].filter(Boolean).join(" · ")}
                </button>
                <CachedGates runId={r.run_id} cached={r.gate_cached} />
              </li>
            ))}
          </ul>
        )}
      </Section>
      {t.runs.length > 0 && (
        <Section title="Result">
          {log.status === "loading" ? <Loading what="result" /> : log.status === "error" ? <ErrorLine error={log.error} /> : log.data.result == null ? <Muted>No result.json for this run.</Muted> : (
            <pre tabIndex={0} className="m-0 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-panel p-3 text-caption text-ink">{JSON.stringify(log.data.result, null, 2)}</pre>
          )}
        </Section>
      )}
      <Section title="Worker log" defaultOpen={false}>
        {t.runs.length === 0 ? <Muted>No log yet. The task has not run.</Muted> : log.status === "loading" ? <Loading what="log" /> : log.status === "error" ? <ErrorLine error={log.error} /> : log.data.worker_log === "" ? <Muted>This run wrote no log output.</Muted> : (
          <>
            {log.data.truncated && <p className="m-0 text-caption text-ink-2">Showing the last 256 KB of this log.</p>}
            <pre tabIndex={0} aria-label="Worker log output" className="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-panel p-3 text-caption text-ink">{log.data.worker_log}</pre>
          </>
        )}
      </Section>
    </>
  );
}

/** `task show`'s plan object → the plan view's shape (used when `plan show` is not needed). */
export const planFromTask = (p: TaskPlan): PlanShow => ({ title: p.title, status: p.status, plan: { id: p.id, tasks: p.task_list ?? [], tier: p.tier, context: p.context }, tasks: p.tasks, review: p.review });

/** Full plan view: summary, context, review (blockers, notes), every task with its live state. */
export function PlanFull({ show }: { show: Load<PlanShow> }) {
  if (show.status === "loading") return <Loading what="plan" />;
  if (show.status === "error") return <ErrorLine error={show.error} />;
  const p = show.data;
  const r = p.review;
  return (
    <>
      <Muted>{[p.status, p.plan.tier, p.revision ? `revision ${p.revision}` : ""].filter(Boolean).join(" · ")}</Muted>
      {p.plan.context && <Section title="Context"><p className="m-0 whitespace-pre-wrap break-words text-label text-ink">{p.plan.context}</p></Section>}
      <Section title="Review">
        <Muted>{[reviewLine(r), r?.reviewer_model].filter(Boolean).join(" · ")}</Muted>
        {p.blockers && p.blockers.length > 0 && <Findings label="Blockers" items={p.blockers} />}
        {p.notes && p.notes.length > 0 && <Findings label="Notes" items={p.notes} />}
      </Section>
      <Section title={`Tasks · ${p.plan.tasks.length}`}>
        {p.plan.tasks.length === 0 ? <Muted>No tasks.</Muted> : <PlanTaskList planId={p.plan.id} list={p.plan.tasks} states={p.tasks} />}
      </Section>
    </>
  );
}
