import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import type { PlanReview, PlanShow, PlanTask, TaskPlan, TaskShow } from "@/actions";
import { recentStatus } from "./Overview";
import { ErrorLine, ReviewFindings } from "./NeedsYouActions";
import type { Load } from "./TaskActions";
import { TaskLifecycle } from "./task/TaskLifecycle";
import type { TaskLive } from "./task/useTaskLive";

/** Collapsible panel section; the header is the toggle (aria-expanded). */
export function Section({ title, defaultOpen = true, children }: { title: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section aria-label={title} className="flex flex-col gap-2 border-b border-line pb-4 last:border-b-0 last:pb-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-label font-semibold text-ink">
        <span className="min-w-0 truncate">{title}</span>
        <ChevronDown aria-hidden="true" className={`stroke-icon size-4 shrink-0 text-ink-2 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
      </button>
      {open && children}
    </section>
  );
}

const Muted = ({ children }: { children: ReactNode }) => <p className="m-0 text-label text-ink-2">{children}</p>;
export const Loading = ({ what }: { what: string }) => <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />{`Loading ${what}`}</p>;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const reviewLine = (r?: PlanReview) => (r ? `${r.verdict ?? "none"} · ${plural(r.blocker_count ?? 0, "blocker")} · ${plural(r.note_count ?? 0, "note")}` : "No review yet");
/** Live state of a plan task; absent = not on the board yet. Never invented. */
const taskState = (s?: string) => (s ? recentStatus(s).label : "Not queued");

function PlanTaskList({ planId, list, states, current, onOpenTask }: { planId: string; list: PlanTask[]; states?: Record<string, string>; current?: string; onOpenTask?: (taskId: string) => void }) {
  return (
    <ol aria-label="Plan tasks" className="m-0 flex flex-col gap-2 p-0">
      {list.map((t) => {
        const full = `${planId}.${t.id}`;
        const me = full === current;
        return (
          <li key={t.id} aria-current={me ? "true" : undefined} className={`flex list-none flex-col gap-1 rounded-md border p-3 ${me ? "border-accent bg-accent-fill" : "border-line"}`}>
            <div className="flex min-w-0 items-center justify-between gap-2">
              {onOpenTask && states?.[t.id] !== undefined ? (
                <button type="button" onClick={() => onOpenTask(full)} className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-label font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">{full}</button>
              ) : (
                <span className="min-w-0 truncate text-label font-medium text-ink">{full}</span>
              )}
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

/** Status, attempt, auto-approve and last error. */
export function TaskHead({ t }: { t: TaskShow }) {
  const st = recentStatus(t.status);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={st.status}>{st.label}</Badge>
        <span className="text-label text-ink-2">{`attempt ${t.attempt}`}</span>
      </div>
      {t.auto_approve?.enabled === true && <p className="m-0 text-label text-ink-2">{`Auto-approve: on, up to ${t.auto_approve.ceiling ?? "reversible"}`}</p>}
      {t.last_error && <p className="m-0 break-words text-label text-bad-ink">{`Last error · ${t.last_error}`}</p>}
    </>
  );
}

const planTaskOf = (t: TaskShow) => t.plan?.task_list?.find((x) => `${t.plan?.id}.${x.id}` === t.id);

/** The task's description from its plan; nothing when the plan has none. */
export function TaskDescription({ t }: { t: TaskShow }) {
  const mine = planTaskOf(t);
  return mine?.description ? <Section title="Description"><p className="m-0 max-w-3xl whitespace-pre-wrap break-words text-label text-ink">{mine.description}</p></Section> : null;
}

/** The task's plan: status line, context, every sibling task (current marked), Open plan. */
export function TaskPlanSection({ t, onOpenPlan, onOpenTask }: { t: TaskShow; onOpenPlan?: (planId: string) => void; onOpenTask?: (taskId: string) => void }) {
  const p = t.plan;
  return (
    <Section title={p ? `Plan · ${p.title || p.id}` : "Plan"}>
      {p ? (
        <>
          <Muted>{[p.status, p.tier, reviewLine(p.review)].filter(Boolean).join(" · ")}</Muted>
          {p.context && <p className="m-0 max-w-3xl whitespace-pre-wrap break-words text-label text-ink">{p.context}</p>}
          {p.task_list && <PlanTaskList planId={p.id} list={p.task_list} states={p.tasks} current={t.id} onOpenTask={onOpenTask} />}
          {onOpenPlan && <div><Button size="sm" variant="secondary" onClick={() => onOpenPlan(p.id)}>Open<span className="sr-only">{` plan ${p.id}`}</span></Button></div>}
        </>
      ) : <Muted>Not part of a plan (or this efk does not report plans).</Muted>}
    </Section>
  );
}

/** Full task view in one column (the Needs-you decision panel): status, progress, description, plan. */
export function TaskFull({ live, onOpenPlan }: { live: TaskLive; onOpenPlan?: (planId: string) => void }) {
  const show = live.show;
  if (show.status === "loading") return <Loading what="task" />;
  if (show.status === "error") return <ErrorLine error={show.error} />;
  const t = show.data;
  return (
    <>
      <TaskHead t={t} />
      <TaskLifecycle t={t} live={live} />
      <TaskDescription t={t} />
      <TaskPlanSection t={t} onOpenPlan={onOpenPlan} />
    </>
  );
}

/** `task show`'s plan object → the plan view's shape (used when `plan show` is not needed). */
export const planFromTask = (p: TaskPlan): PlanShow => ({ title: p.title, status: p.status, plan: { id: p.id, tasks: p.task_list ?? [], tier: p.tier, context: p.context }, tasks: p.tasks, review: p.review, blockers: p.blockers, notes: p.notes, prior_review: p.prior_review, prior_blockers: p.prior_blockers, prior_notes: p.prior_notes, findings_unavailable: p.findings_unavailable });

export const PlanMeta = ({ p }: { p: PlanShow }) => <Muted>{[p.status, p.plan.tier, p.revision ? `revision ${p.revision}` : ""].filter(Boolean).join(" · ")}</Muted>;

export const PlanContextSection = ({ p }: { p: PlanShow }) =>
  p.plan.context ? <Section title="Context"><p className="m-0 max-w-3xl whitespace-pre-wrap break-words text-label text-ink">{p.plan.context}</p></Section> : null;

export const PlanReviewSection = ({ p, revising }: { p: PlanShow; revising?: boolean }) => (
  <Section title="Review">
    <ReviewFindings show={p} revising={revising} />
  </Section>
);

export const PlanTasksSection = ({ p, onOpenTask }: { p: PlanShow; onOpenTask?: (taskId: string) => void }) => (
  <Section title={`Tasks · ${p.plan.tasks.length}`}>
    {p.plan.tasks.length === 0 ? <Muted>No tasks.</Muted> : <PlanTaskList planId={p.plan.id} list={p.plan.tasks} states={p.tasks} onOpenTask={onOpenTask} />}
  </Section>
);

/** Full plan view in one column: summary, context, review (blockers, notes), every task with its live state. */
export function PlanFull({ show, revising }: { show: Load<PlanShow>; revising?: boolean }) {
  if (show.status === "loading") return <Loading what="plan" />;
  if (show.status === "error") return <ErrorLine error={show.error} />;
  const p = show.data;
  return (
    <>
      <PlanMeta p={p} />
      <PlanContextSection p={p} />
      <PlanReviewSection p={p} revising={revising} />
      <PlanTasksSection p={p} />
    </>
  );
}
