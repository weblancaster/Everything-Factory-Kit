// The task's progress as a Trace (shadcn AI Elements Plan + Task patterns): Queued → Building →
// Verifying → Release, each line opening to its evidence; earlier attempts fold underneath.
import { History } from "lucide-react";
import type { ReactNode } from "react";
import { StatusIcon } from "@/components/ds/StatusIcon";
import type { Status } from "@/components/ds/status";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle, type TraceStatus } from "@/components/ui/trace";
import { fmtStarted, runUsageText, type TaskLog, type TaskRun, type TaskShow } from "@/actions";
import { gateRows, type GatePhase } from "@/gates";
import { taskLifecycle, type Attempt, type Step, type StepStatus } from "@/lifecycle";
import { recentStatus } from "@/time";
import { ErrorLine } from "../NeedsYouActions";
import type { Load } from "../TaskActions";
import { GateResults } from "./GateResults";
import { LiveLog } from "./LiveLog";
import type { TaskLive } from "./useTaskLive";

const ICON: Record<StepStatus, Status> = { done: "ok", running: "running", error: "bad", human: "human", pending: "pending" };
const LINE: Record<StepStatus, TraceStatus | undefined> = { done: undefined, running: "running", error: "error", human: "human", pending: "pending" };
const Muted = ({ children }: { children: ReactNode }) => <p className="m-0 text-label text-ink-2">{children}</p>;

/** One step of a lifecycle trace (task or plan). */
export type TraceStep = { key: string; status: StepStatus; title: string; detail: string; since?: string };

export function StepLine({ status, title, detail, since }: { status: StepStatus; title: string; detail: string; since?: string }) {
  return (
    <TraceLine status={LINE[status]}>
      <TraceIcon>
        <StatusIcon status={ICON[status]} />
      </TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {detail && <TraceDescription title={since ? `since ${fmtStarted(since)}` : undefined}>{detail}</TraceDescription>}
    </TraceLine>
  );
}

function WithLog({ log, children }: { log?: Load<TaskLog>; children: (l: TaskLog) => ReactNode }) {
  if (!log || log.status === "loading") return <Muted>Loading this run…</Muted>;
  if (log.status === "error") return <ErrorLine error={log.error} />;
  return <>{children(log.data)}</>;
}

function RunMeta({ run }: { run: TaskRun }) {
  return <p className="m-0 text-caption text-ink-2">{[`Run ${run.run_id}`, `started ${fmtStarted(run.started_at)}`, run.harness, run.model, runUsageText(run)].filter(Boolean).join(" · ")}</p>;
}

/** result.json's title, summary and branch when it has them. */
function ResultSummary({ result }: { result: unknown }) {
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const str = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : "");
  if (!str("title") && !str("summary") && !str("branch")) return null;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-line p-3">
      {str("title") && <p className="m-0 text-label font-medium text-ink">{str("title")}</p>}
      {str("summary") && <p className="m-0 line-clamp-6 text-label whitespace-pre-wrap break-words text-ink-2">{str("summary")}</p>}
      {str("branch") && <p className="m-0 font-mono text-caption text-ink-2">{str("branch")}</p>}
    </div>
  );
}

function BuildBody({ run, log, live }: { run: TaskRun; log?: Load<TaskLog>; live: boolean }) {
  return (
    <div className="flex flex-col gap-2">
      <RunMeta run={run} />
      <WithLog log={log}>
        {(l) => (
          <>
            <ResultSummary result={l.result} />
            <LiveLog
              label="Worker log"
              text={l.worker_log}
              live={live}
              truncated={l.truncated}
              empty={live ? "No output yet. Some harnesses only write their log when the run ends." : "This run wrote no log output."}
            />
          </>
        )}
      </WithLog>
    </div>
  );
}

function VerifyBody({ run, log, gates, live }: { run: TaskRun; log?: Load<TaskLog>; gates: string[]; live: boolean }) {
  return (
    <WithLog log={log}>
      {(l) => {
        // An efk from before live gate state leaves `gate_live` out; null means verify has not written it yet.
        const unsupported = live && l.gate_live === undefined;
        const phase: GatePhase = run.gate_codes || l.gate_codes ? "done" : live && !unsupported ? "live" : "none";
        const rows = gateRows({ phase, configured: gates, codes: run.gate_codes ?? l.gate_codes, cached: run.gate_cached, log: phase === "live" ? l.gate_log_live : l.gate_log, live: l.gate_live });
        return (
          <div className="flex flex-col gap-2">
            {run.message && <p className="m-0 text-label break-words text-ink">{run.message}</p>}
            {phase === "live" && !l.gate_live && <Muted>Waiting for the gates to start.</Muted>}
            {phase === "none" ? (
              <Muted>{unsupported ? "Gate results appear when verify finishes." : "No per-gate results were recorded for this run."}</Muted>
            ) : (
              <GateResults rows={rows} truncated={phase === "live" ? l.gate_log_live_truncated : l.gate_log_truncated} />
            )}
          </div>
        );
      }}
    </WithLog>
  );
}

function QueuedBody({ t }: { t: TaskShow }) {
  const p = t.plan;
  const deps = p?.task_list?.find((x) => `${p.id}.${x.id}` === t.id)?.depends_on ?? [];
  /** `task show` lists dependencies as full ids; states are known for this plan's tasks only. */
  const stateOf = (d: string) => (p && d.startsWith(`${p.id}.`) ? p.tasks?.[d.slice(p.id.length + 1)] : undefined);
  return (
    <div className="flex flex-col gap-2">
      {deps.length === 0 ? (
        <Muted>No dependencies: it starts when a worker is free.</Muted>
      ) : (
        <ul aria-label="Depends on" className="m-0 flex flex-col gap-1 p-0">
          {deps.map((d) => {
            const st = stateOf(d);
            return (
              <li key={d} className="flex list-none items-center gap-2 text-label text-ink">
                <StatusIcon status={st ? recentStatus(st).status : "pending"} />
                <span className="font-mono">{d}</span>
                <span className="text-ink-2">{st ? recentStatus(st).label : "Not queued"}</span>
              </li>
            );
          })}
        </ul>
      )}
      {t.role && <p className="m-0 text-caption text-ink-2">{`Role ${t.role}`}</p>}
    </div>
  );
}

function ChangedFiles({ files }: { files: string[] }) {
  const shown = files.slice(0, 40);
  return (
    <ul aria-label="Changed files" className="m-0 flex flex-col gap-0.5 p-0">
      {shown.map((f) => (
        <li key={f} className="list-none truncate font-mono text-caption text-ink">{f}</li>
      ))}
      {files.length > shown.length && <li className="list-none text-caption text-ink-2">{`and ${files.length - shown.length} more`}</li>}
    </ul>
  );
}

function releaseLines(t: TaskShow): string[] {
  const m = t.merge;
  return [
    m?.base ? (m.clean === false ? `Conflicts with ${m.base}` : m.clean ? `Merges cleanly into ${m.base}` : `Base ${m.base}`) : "",
    t.verified_sha ? `Verified ${t.verified_sha.slice(0, 12)}` : "",
    t.released_at ? `Released ${fmtStarted(t.released_at)}` : "",
  ].filter(Boolean);
}

function ReleaseBody({ t }: { t: TaskShow }) {
  const lines = releaseLines(t);
  return (
    <div className="flex flex-col gap-2">
      {lines.length > 0 && <p className="m-0 text-label text-ink">{lines.join(" · ")}</p>}
      {t.last_message && <p className="m-0 text-label break-words text-ink-2">{t.last_message}</p>}
      {t.merge?.changed_files?.length ? <ChangedFiles files={t.merge.changed_files} /> : null}
    </div>
  );
}

function stepBody(step: Step, t: TaskShow, run: TaskRun | null, live: TaskLive): ReactNode {
  if (step.status === "pending") return null;
  if (step.key === "queued") return <QueuedBody t={t} />;
  if (!run) return null;
  const log = live.logs[run.run_id];
  if (step.key === "building") return <BuildBody run={run} log={log} live={t.status === "claimed"} />;
  if (step.key === "verifying") return <VerifyBody run={run} log={log} gates={live.gates} live={t.status === "submitted"} />;
  return releaseLines(t).length || t.last_message || t.merge?.changed_files?.length ? <ReleaseBody t={t} /> : null;
}

/** A step line; with a body it is a collapsible that starts open while the step is live, failed or waiting on you. */
export function StepRow({ step, body }: { step: TraceStep; body: ReactNode }) {
  const line = <StepLine status={step.status} title={step.title} detail={step.detail} since={step.since} />;
  if (!body) return <div data-step={step.key}>{line}</div>;
  return (
    <TraceCollapsible data-step={step.key} defaultOpen={step.status === "running" || step.status === "error" || step.status === "human"}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{body}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function EarlierAttempts({ earlier, live }: { earlier: Attempt[]; live: TaskLive }) {
  if (earlier.length === 0) return null;
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine>
          <TraceIcon>
            <History className="stroke-icon text-ink-2" />
          </TraceIcon>
          <TraceTitle>{earlier.length === 1 ? "1 earlier attempt" : `${earlier.length} earlier attempts`}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {earlier.map((a) => (
            <TraceCollapsible key={a.run.run_id} onOpenChange={(o) => o && live.onExpandRun(a.run.run_id)}>
              <TraceCollapsibleTrigger>
                <StepLine status={a.run.outcome === "verified_pass" ? "done" : "error"} title={`Attempt ${a.n}`} detail={a.text} />
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <div className="flex flex-col gap-3">
                  <BuildBody run={a.run} log={live.logs[a.run.run_id]} live={false} />
                  <VerifyBody run={a.run} log={live.logs[a.run.run_id]} gates={live.gates} live={false} />
                </div>
              </TraceCollapsibleContent>
            </TraceCollapsible>
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** The task's steps as a Trace (no heading): the task view's Progress, and nested in the plan view. */
export function TaskTrace({ t, live }: { t: TaskShow; live: TaskLive }) {
  const l = taskLifecycle(t, live.now);
  return (
    <Trace>
      {/* Keyed by status too: a step that changes state re-opens or folds to its new default. */}
      {l.steps.map((s) => (
        <StepRow key={`${s.key}:${s.status}`} step={s} body={stepBody(s, t, l.current, live)} />
      ))}
      <EarlierAttempts earlier={l.earlier} live={live} />
    </Trace>
  );
}

/** What a screen reader hears when the current step changes: its title, never the ticking duration. */
export function announceOf(steps: TraceStep[]): string {
  const cur = steps.find((s) => s.status !== "done" && s.status !== "pending") ?? steps.filter((s) => s.status === "done").at(-1);
  return cur ? cur.title : "";
}

/** "Couldn't refresh" under a heading whose data is from the last good read. */
export function RefreshNote({ error }: { error: { code: string } | null }) {
  if (!error) return null;
  return <p role="status" className="m-0 text-caption text-ink-2">{`Couldn't refresh (${error.code}). Showing the last update; retrying.`}</p>;
}

/** Progress section of the task view. */
export function TaskLifecycle({ t, live }: { t: TaskShow; live: TaskLive }) {
  const l = taskLifecycle(t, live.now);
  return (
    <section aria-label="Progress" className="flex flex-col gap-3 border-b border-line pb-4 last:border-b-0 last:pb-0">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-label font-semibold text-ink">Progress</h3>
        <span className="text-caption text-ink-2 tabular-nums">{`${l.done} of ${l.steps.length} steps`}</span>
      </div>
      <p aria-live="polite" className="sr-only">{announceOf(l.steps)}</p>
      <RefreshNote error={live.refreshError} />
      <TaskTrace t={t} live={live} />
    </section>
  );
}
