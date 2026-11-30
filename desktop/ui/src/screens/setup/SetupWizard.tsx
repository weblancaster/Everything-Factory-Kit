import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import type { ActionError, Call } from "@/actions";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { IconButton } from "@/components/ds/IconButton";
import { Spinner } from "@/components/ds/Spinner";
import { WizardModal } from "@/components/shell/WizardModal";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { fmtWhen, machineZone, onlyNonEmpty, type RoutinePreview } from "@/routines";
import {
  addWorkflow, answer, answerToSend, cancelWorkflow, closeAction, createAndRegister, decide, enterView, finish, followUp, followUpKey, inflight, inflightStore, initialState, isDirty, isMcpCommand, isScheduleQuestion, keepRows, lastRoot, listedId, load,
  preview as previewSchedule, register, rememberRoot, resume, reviewView, saveWorkflow, setupError, skipFollowUp, stageOf, startFromPack, withoutWarning, workflowFormError, workflowId,
  type Discover, type InitResult, type Mode, type Question, type Rec, type Review, type SetupError, type SetupProbe, type View, type WizardState, type WorkflowForm,
} from "@/setup";
import { remediationFor, useStore } from "../NeedsYouActions";
import { OtherWays } from "./OtherWays";
import { Stepper } from "./Stepper";

/** Every string of the New factory window (plan § User journey). The steps render only these. */
export const SETUP_COPY = {
  modalTitle: "New factory",
  browserOnly: "Setting up in the app needs the EFK desktop app. In a browser, use your AI agent or a terminal.",
  otherWays: "Set up with your AI agent or in a terminal instead",
  pick: "Pick the folder this factory works in. EFK keeps its own files in a .factory folder inside it.",
  chooseFolder: "Choose folder…",
  chooseAnother: "Choose another folder…",
  checking: "Checking the folder",
  registered: (name: string) => `This folder is already the factory ${name}.`,
  openFactory: "Open factory",
  next: "Next",
  skip: "Skip",
  listHint: "One per line.",
  pickHint: "Pick one or more. The order you pick them in is kept.",
  cron: "Schedule (cron)",
  cronPlaceholder: "30 8 * * 1-5",
  zone: "Time zone",
  nextRun: (when: string) => `Next: ${when}`,
  startMyself: "I start it myself",
  workflowTitle: "Describe a workflow",
  workflowIntro: "Something you do again and again that this factory should help with. EFK asks about the details next.",
  name: "Name",
  trigger: "What starts it",
  step: (n: number) => `Step ${n}`,
  addStep: "Add step",
  removeStep: (n: number) => `Remove step ${n}`,
  doneWhen: "Done when",
  savedAs: (id: string) => `Saved as ${id}`,
  saveWorkflow: "Save workflow",
  cancel: "Cancel",
  followUpTitle: (name: string) => `Follow-up questions for “${name}”`,
  followUpIntro: "Your agent CLI reads this workflow once and writes up to 5 questions about what is still unclear. It can take a few minutes.",
  intentTitle: "Follow-up questions about your goals",
  intentIntro: "Your agent CLI reads your answers once and writes up to 5 questions about what is still unclear. It can take a few minutes.",
  askAgent: "Ask my agent",
  disclosure: " starts your agent CLI in the background with its permission prompts turned off, like the factory's own workers. It can read and change any file your user account can. EFK keeps only the questions it writes.",
  waiting: "Waiting for your agent CLI",
  waitingHint: "You can close this window. The questions are saved in the folder when your agent finishes.",
  tryAgain: "Try again",
  continueWithout: "Continue without follow-up questions",
  /** In-app lines for the run's failures, shown instead of the CLI remediation. */
  runFailed: {
    INTERVIEW_CLARIFY_RUN_FAILED: "Your agent CLI did not answer.",
    INTERVIEW_NO_HARNESS: "Your agent CLI did not answer.",
    INTERVIEW_CLARIFY_TIMEOUT: "Your agent CLI did not finish within 5 minutes.",
    INTERVIEW_CLARIFY_BUSY: "Your agent CLI is still working on this interview.",
  } as Record<string, string>,
  workflowsTitle: "Workflows",
  addAnother: "Add another workflow",
  finishInterview: "Finish interview",
  finding: "Finding recommendations",
  toolsTitle: "Recommended tools and skills",
  toolsIntro: "Each one is your call. Nothing is added unless you say yes.",
  kind: { catalogue: "Kit", skill: "Skill", mcp: "MCP server" } as Record<Rec["kind"], string>,
  added: "Added",
  declined: "Declined",
  add: "Add",
  noThanks: "No thanks",
  addServer: "Add server",
  mcpLabel: "Command that starts the server",
  mcpHint: "One program name or path, no arguments.",
  mcpInvalid: "Use one program name or path, with no spaces or arguments.",
  auditWarnings: "This skill has audit warnings:",
  addAnyway: "Add anyway",
  leftToDecide: (n: number) => `${n} left to decide`,
  continue: "Continue",
  noRecs: "No recommendations for this factory.",
  reviewTitle: "Review and create",
  reviewLead: "Nothing runs until you approve its config in the factory's Inbox.",
  reviewAbout: "About",
  reviewNever: "Never without you",
  reviewWorkflows: "Workflows",
  reviewTools: "Tools",
  neverEmpty: "Only EFK's built-in safeguards (merges, posts, trades).",
  toolsCount: (added: number, declined: number) => `${added} added · ${declined} declined`,
  /** The About card's lines: the form's own labels, so the review reads as the form did. */
  metrics: "How you'll know it works",
  cadence: "How often it works",
  harness: "Agent that runs it",
  merge: "Who merges pull requests",
  limits: "Limits",
  githubRepo: "GitHub repo",
  automatic: "Automatic",
  none: "none",
  originDefault: "this checkout's origin",
  harnessLabels: { "claude-code": "Claude Code", codex: "Codex", hermes: "Hermes", pi: "Pi", antigravity: "Antigravity" } as Record<string, string>,
  mergeLabels: { AUTO: "EFK merges", REVIEWED: "I approve each", HUMAN: "I merge" } as Record<string, string>,
  kindQuestion: "What kind of factory is it?",
  closeDirty: "Close and lose your unsaved changes?",
  keepEditing: "Keep editing",
  closeAnyway: "Close",
  folderDirty: "Choose another folder and lose your unsaved changes?",
  folderAnyway: "Choose another folder",
  code: "Code",
  codeDesc: "A git repo. Each change ships as a pull request.",
  folder: "Folder",
  folderDesc: "Plain files, no git. You approve each output.",
  notGit: "This folder is not a git repo, so only Folder is available.",
  createFactory: "Create factory",
  created: "Factory created",
  rolesRun: (harnesses: string[]) => `Its roles run on ${harnesses.join(", ")}.`,
  noHarness: "No agent CLI found on PATH yet; set one in its config.",
  registerIntro: "Add it to EFK so it runs and shows here. Then approve its config in its Inbox.",
  addToEfk: "Add to EFK and open",
  checkAgain: "Check again",
};

type Shared = { busy?: boolean; error?: SetupError | null };

function Field({ label, htmlFor, children, className }: { label: string; htmlFor: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <Label htmlFor={htmlFor} className="font-medium">{label}</Label>
      {children}
    </div>
  );
}

const Heading = ({ children }: { children: ReactNode }) => <h3 className="m-0 text-body font-semibold text-ink">{children}</h3>;
const Note = ({ children }: { children: ReactNode }) => <p className="m-0 text-label text-ink-2">{children}</p>;
const Actions = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>;
/** The one sticky bar at the bottom of a stage (D6). Inline row actions keep using `Actions`. */
function StepFooter({ children, ...marker }: { children: ReactNode; "data-setup-footer"?: "" }) {
  return <div {...marker} data-setup-actions className="sticky bottom-0 z-10 -mx-8 mt-auto flex items-center justify-end gap-2 border-t border-line bg-card px-8 py-4">{children}</div>;
}
const Waiting = ({ children }: { children: ReactNode }) => <p role="status" className="m-0 flex items-center gap-2 text-label text-ink-2"><Spinner size="sm" decorative />{children}</p>;

/**
 * A failure in the wizard: the code and efk's own message, then the remediation on its own line. The message names what
 * failed (the open question, the exit code and log); the remediation is efk's advice for the code.
 */
export function SetupErrorLine({ error }: { error: ActionError }) {
  const help = remediationFor(error);
  return (
    <div role="alert" className="flex flex-col gap-1 text-caption text-bad-ink">
      <p className="m-0">{error.message ? `${error.code}. ${error.message}` : error.code}</p>
      {help !== error.message && <p className="m-0">{help}</p>}
    </div>
  );
}

/** The picked folder (truncated, monospace) and the way to pick another one. */
export function RootLine({ root, busy, onChoose }: { root: string; busy?: boolean; onChoose?: () => void }) {
  return (
    <div className="flex items-center gap-2">
      <p data-setup-root title={root} className="m-0 min-w-0 flex-1 truncate font-mono text-label text-ink-2">{root}</p>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onChoose}>{SETUP_COPY.chooseAnother}</Button>
    </div>
  );
}

export function FolderStep({ busy, error, onChoose }: Shared & { onChoose?: () => void }) {
  return (
    <section data-setup-step="pick" className="flex flex-col gap-3">
      <Note>{SETUP_COPY.pick}</Note>
      {error && <SetupErrorLine error={error} />}
      {busy && <Waiting>{SETUP_COPY.checking}</Waiting>}
      <OtherWays />
      <StepFooter><Button variant="primary" loading={busy} onClick={onChoose}>{SETUP_COPY.chooseFolder}</Button></StepFooter>
    </section>
  );
}

export function RegisteredStep({ name, onOpen }: { name: string; onOpen?: () => void }) {
  return (
    <section data-setup-step="registered" className="flex flex-col gap-3">
      <p className="m-0 text-body text-ink">{SETUP_COPY.registered(name)}</p>
      <StepFooter><Button variant="primary" onClick={onOpen}>{SETUP_COPY.openFactory}</Button></StepFooter>
    </section>
  );
}

/** "Mon 30 Nov, 08:30" in the zone for the UTC timestamp efk prints; anything else is shown as given. */
function nextRunText(raw: string, zone: string): string {
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
  if (Number.isNaN(ms)) return raw;
  try {
    return fmtWhen(Math.floor(ms / 1000), zone.trim() || machineZone());
  } catch {
    return raw;
  }
}

export type QuestionStepProps = Shared & {
  question: Question;
  /** The typed text, or the values picked so far, in click order, for a list with choices. */
  value: string | string[];
  onValue?: (v: string | string[]) => void;
  cron?: string;
  zone?: string;
  onCron?: (v: string) => void;
  onZone?: (v: string) => void;
  preview?: RoutinePreview | null;
  previewError?: string | null;
  onNext?: () => void;
  onSkip?: () => void;
  /** "I start it myself" on the schedule question. */
  onNone?: () => void;
};

/** One interview question: the input is chosen by the question's kind, choices and id (plan § Question input by kind). */
export function QuestionStep(p: QuestionStepProps) {
  const { question: qn } = p;
  const picked = Array.isArray(p.value) ? p.value : p.value ? [p.value] : [];
  const typed = Array.isArray(p.value) ? p.value.join(", ") : p.value;
  const ready = Boolean(qn.optional) || (qn.choices?.length ? picked.length > 0 : typed.trim() !== "");
  const enter = (e: { key: string; preventDefault: () => void }, ok: boolean) => {
    if (e.key === "Enter" && ok && !p.busy) { e.preventDefault(); p.onNext?.(); }
  };
  if (isScheduleQuestion(qn)) {
    const cron = p.cron ?? "";
    const zone = p.zone ?? "";
    return (
      <section data-setup-step="question" className="flex flex-col gap-3">
        <p id="setup-question" className="m-0 break-words text-body text-ink">{qn.text}</p>
        {qn.why && <Note>{qn.why}</Note>}
        <div className="flex items-start gap-2">
          <Field label={SETUP_COPY.cron} htmlFor="setup-cron" className="flex-1">
            <Input id="setup-cron" className="font-mono" autoFocus placeholder={SETUP_COPY.cronPlaceholder} value={cron} onChange={(e) => p.onCron?.(e.target.value)} onKeyDown={(e) => enter(e, Boolean(p.preview))} />
          </Field>
          <Field label={SETUP_COPY.zone} htmlFor="setup-zone" className="flex-1">
            <Input id="setup-zone" value={zone} onChange={(e) => p.onZone?.(e.target.value)} onKeyDown={(e) => enter(e, Boolean(p.preview))} />
          </Field>
        </div>
        {(p.preview || p.previewError) && (
          <div data-preview className="flex flex-col gap-1 rounded-lg bg-panel p-3">
            {p.previewError ? (
              <p role="alert" className="m-0 text-label text-bad-ink">{p.previewError}</p>
            ) : p.preview && (
              <>
                <p className="m-0 text-body text-ink">{p.preview.text}</p>
                {p.preview.next[0] && <Note>{SETUP_COPY.nextRun(nextRunText(p.preview.next[0], zone))}</Note>}
              </>
            )}
          </div>
        )}
        {p.error && <SetupErrorLine error={p.error} />}
        <StepFooter>
          <Button disabled={p.busy} onClick={p.onNone}>{SETUP_COPY.startMyself}</Button>
          <Button variant="primary" disabled={!p.preview} loading={p.busy} onClick={p.onNext}>{SETUP_COPY.next}</Button>
        </StepFooter>
      </section>
    );
  }
  let input: ReactNode;
  let hint: ReactNode = null;
  if (qn.choices?.length && qn.kind === "list") {
    // Radix defaults a multiple group to role="toolbar"; pressed toggles in a labelled group are role="group".
    input = (
      <ToggleGroup type="multiple" role="group" aria-labelledby="setup-question" value={picked} onValueChange={(v) => p.onValue?.(v)}>
        {qn.choices.map((c) => <ToggleGroupItem key={c} value={c}>{c}</ToggleGroupItem>)}
      </ToggleGroup>
    );
    hint = <Note>{SETUP_COPY.pickHint}</Note>;
  } else if (qn.choices?.length) {
    input = (
      <ToggleGroup type="single" aria-labelledby="setup-question" value={picked[0] ?? ""} onValueChange={onlyNonEmpty((v) => p.onValue?.(v))}>
        {qn.choices.map((c) => <ToggleGroupItem key={c} value={c}>{c}</ToggleGroupItem>)}
      </ToggleGroup>
    );
  } else if (qn.kind === "list") {
    input = <Textarea aria-labelledby="setup-question" autoFocus rows={4} value={typed} onChange={(e) => p.onValue?.(e.target.value)} />;
    hint = <Note>{SETUP_COPY.listHint}</Note>;
  } else {
    input = <Input aria-labelledby="setup-question" autoFocus value={typed} onChange={(e) => p.onValue?.(e.target.value)} onKeyDown={(e) => enter(e, ready)} />;
  }
  return (
    <section data-setup-step="question" className="flex flex-col gap-3">
      <p id="setup-question" className="m-0 break-words text-body text-ink">{qn.text}</p>
      {qn.why && <Note>{qn.why}</Note>}
      {input}
      {hint}
      {p.error && <SetupErrorLine error={p.error} />}
      <StepFooter>
        {qn.optional && <Button disabled={p.busy} onClick={p.onSkip}>{SETUP_COPY.skip}</Button>}
        <Button variant="primary" disabled={!ready} loading={p.busy} onClick={p.onNext}>{SETUP_COPY.next}</Button>
      </StepFooter>
    </section>
  );
}

export type WorkflowStepProps = Shared & {
  form: WorkflowForm;
  /** Ids of the workflows already recorded; the new id is unique among them. */
  taken: readonly string[];
  /** The form rule that failed (`workflowFormError`), shown after a save attempt. */
  formError?: string | null;
  onForm?: (f: WorkflowForm) => void;
  onSave?: () => void;
  onCancel?: () => void;
};

const MAX_STEPS = 20;

/** The workflow form: only what efk requires (name, trigger, steps, done when). efk asks the rest as gap questions. */
export function WorkflowStep({ form, taken, formError, error, busy, onForm, onSave, onCancel }: WorkflowStepProps) {
  const set = (patch: Partial<WorkflowForm>) => onForm?.({ ...form, ...patch });
  const setStep = (i: number, v: string) => set({ steps: form.steps.map((s, j) => (j === i ? v : s)) });
  const name = form.name.trim();
  return (
    <section data-setup-step="workflow" className="flex flex-col gap-3">
      <Heading>{SETUP_COPY.workflowTitle}</Heading>
      <Note>{SETUP_COPY.workflowIntro}</Note>
      <Field label={SETUP_COPY.name} htmlFor="setup-wf-name">
        <Input id="setup-wf-name" autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label={SETUP_COPY.trigger} htmlFor="setup-wf-trigger">
        <Input id="setup-wf-trigger" value={form.trigger} onChange={(e) => set({ trigger: e.target.value })} />
      </Field>
      {form.steps.map((s, i) => (
        <Field key={i} label={SETUP_COPY.step(i + 1)} htmlFor={`setup-wf-step-${i}`}>
          <div className="flex items-center gap-2">
            <Input id={`setup-wf-step-${i}`} className="min-w-0 flex-1" value={s} onChange={(e) => setStep(i, e.target.value)} />
            {form.steps.length > 1 && (
              <IconButton size="sm" variant="ghost" label={SETUP_COPY.removeStep(i + 1)} icon={<X aria-hidden="true" />} disabled={busy} onClick={() => set({ steps: form.steps.filter((_, j) => j !== i) })} />
            )}
          </div>
        </Field>
      ))}
      <div>
        <Button variant="ghost" size="sm" disabled={busy || form.steps.length >= MAX_STEPS} onClick={() => set({ steps: [...form.steps, ""] })}>
          <Plus aria-hidden="true" />{SETUP_COPY.addStep}
        </Button>
      </div>
      <Field label={SETUP_COPY.doneWhen} htmlFor="setup-wf-done">
        <Input id="setup-wf-done" value={form.doneWhen} onChange={(e) => set({ doneWhen: e.target.value })} />
      </Field>
      {name && <p className="m-0 text-caption text-ink-2">{SETUP_COPY.savedAs(workflowId(name, taken))}</p>}
      {formError && <p role="alert" className="m-0 text-caption text-bad-ink">{formError}</p>}
      {error && <SetupErrorLine error={error} />}
      <StepFooter>
        {taken.length > 0 && <Button disabled={busy} onClick={onCancel}>{SETUP_COPY.cancel}</Button>}
        <Button variant="primary" loading={busy} onClick={onSave}>{SETUP_COPY.saveWorkflow}</Button>
      </StepFooter>
    </section>
  );
}

export function FinishStep({ names, busy, error, onAdd, onFinish }: Shared & { names: string[]; onAdd?: () => void; onFinish?: () => void }) {
  return (
    <section data-setup-step="finish" className="flex flex-col gap-3">
      <Heading>{SETUP_COPY.workflowsTitle}</Heading>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {names.map((n, i) => <li key={`${i}-${n}`} className="break-words text-body text-ink">{n}</li>)}
      </ul>
      {error && <SetupErrorLine error={error} />}
      {busy && <Waiting>{SETUP_COPY.finding}</Waiting>}
      <StepFooter>
        <Button disabled={busy} onClick={onAdd}>{SETUP_COPY.addAnother}</Button>
        <Button variant="primary" loading={busy} onClick={onFinish}>{SETUP_COPY.finishInterview}</Button>
      </StepFooter>
    </section>
  );
}

export type FollowUpStepProps = Shared & {
  /** null = the intent-level pass (questions about the goals). */
  workflow: string | null;
  name: string;
  /** A run for this folder and workflow is in flight (also after the sheet was reopened). */
  running?: boolean;
  onAsk?: () => void;
  onSkip?: () => void;
};

/** The agent-written follow-up questions: the disclosure, then the run, its failure and the way past it. */
export function FollowUpStep({ workflow, name, running, error, busy, onAsk, onSkip }: FollowUpStepProps) {
  const failed = !running && error ? error : null;
  const inApp = failed ? SETUP_COPY.runFailed[failed.code] : undefined;
  return (
    <section data-setup-step="follow-up" className="flex flex-col gap-3">
      <Heading>{workflow ? SETUP_COPY.followUpTitle(name) : SETUP_COPY.intentTitle}</Heading>
      <Note>{workflow ? SETUP_COPY.followUpIntro : SETUP_COPY.intentIntro}</Note>
      <p data-setup-disclosure className="m-0 text-label text-ink-2"><strong className="font-medium text-ink">{SETUP_COPY.askAgent}</strong>{SETUP_COPY.disclosure}</p>
      {running ? (
        <>
          <Waiting>{SETUP_COPY.waiting}</Waiting>
          <Note>{SETUP_COPY.waitingHint}</Note>
        </>
      ) : (
        <>
          {failed && <SetupErrorLine error={inApp ? { code: failed.code, message: inApp } : failed} />}
          {/* The detail names the exit code and the run.log; BUSY's names a CLI command, which the in-app line replaces. */}
          {failed && inApp && failed.code !== "INTERVIEW_CLARIFY_BUSY" && <p className="m-0 text-caption text-ink-2 font-mono">{failed.message}</p>}
          <StepFooter>
            {failed ? (
              <>
                {failed.code !== "INTERVIEW_CLARIFY_BUSY" && <Button disabled={busy} onClick={onSkip}>{SETUP_COPY.continueWithout}</Button>}
                <Button variant="primary" loading={busy} onClick={onAsk}>{SETUP_COPY.tryAgain}</Button>
              </>
            ) : (
              <Button variant="primary" loading={busy} onClick={onAsk}>{SETUP_COPY.askAgent}</Button>
            )}
          </StepFooter>
        </>
      )}
    </section>
  );
}

export type ToolsStepProps = Shared & {
  discover: Discover;
  /** The id of the recommendation whose MCP command input is open. */
  mcpOpen?: string | null;
  command?: string;
  /** Audit warnings a failed `kit add skill:…` printed, by recommendation id. */
  warnings?: Record<string, string[]>;
  /** The recommendation a running decision belongs to; its buttons spin, the others only wait. */
  pending?: string | null;
  onAdd?: (rec: Rec) => void;
  onDecline?: (rec: Rec) => void;
  onCommand?: (v: string) => void;
  onAddServer?: (rec: Rec) => void;
  onAddAnyway?: (rec: Rec) => void;
  onContinue?: () => void;
};

/** One recommendation: what it is, then Add / No thanks, or what was decided. */
function ToolRow({ rec, p }: { rec: Rec; p: ToolsStepProps }) {
  const decided = rec.decision === "accepted" || rec.decision === "declined";
  const warnings = p.warnings?.[rec.id];
  const asking = p.mcpOpen === rec.id;
  const command = (p.command ?? "").trim();
  const invalid = asking && command !== "" && !isMcpCommand(command);
  const mine = p.pending === rec.id;
  const wait = Boolean(p.busy) && !mine;
  return (
    <li data-rec={rec.id} className="flex flex-col gap-2 border-t border-line pt-3">
      <div className="flex items-center gap-2">
        <span title={rec.name} className="min-w-0 flex-1 truncate text-body text-ink">{rec.name}</span>
        <Badge>{SETUP_COPY.kind[rec.kind]}</Badge>
        {decided && <Badge tone={rec.decision === "accepted" ? "ok" : "neutral"}>{rec.decision === "accepted" ? SETUP_COPY.added : SETUP_COPY.declined}</Badge>}
      </div>
      {!decided && (
        <>
          <Note>{rec.ask}</Note>
          {warnings && (
            <>
              <Note>{SETUP_COPY.auditWarnings}</Note>
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-label text-ink-2">
                {warnings.map((w, i) => <li key={`${i}-${w}`} className="flex gap-2"><span aria-hidden="true">•</span><span className="min-w-0 break-words">{w}</span></li>)}
              </ul>
            </>
          )}
          {asking && (
            <Field label={SETUP_COPY.mcpLabel} htmlFor="setup-mcp-command">
              <Input id="setup-mcp-command" className="font-mono" autoFocus placeholder="/usr/local/bin/server-mcp" aria-invalid={invalid ? true : undefined} value={p.command ?? ""} onChange={(e) => p.onCommand?.(e.target.value)} />
              <p className="m-0 text-caption text-ink-2">{invalid ? SETUP_COPY.mcpInvalid : SETUP_COPY.mcpHint}</p>
            </Field>
          )}
          <Actions>
            <Button disabled={p.busy} onClick={() => p.onDecline?.(rec)}>{SETUP_COPY.noThanks}</Button>
            {warnings ? (
              <Button variant="primary" loading={mine} disabled={wait} onClick={() => p.onAddAnyway?.(rec)}>{SETUP_COPY.addAnyway}</Button>
            ) : asking ? (
              <Button variant="primary" loading={mine} disabled={wait || !isMcpCommand(command)} onClick={() => p.onAddServer?.(rec)}>{SETUP_COPY.addServer}</Button>
            ) : (
              <Button variant="primary" loading={mine} disabled={wait} onClick={() => p.onAdd?.(rec)}>{SETUP_COPY.add}</Button>
            )}
          </Actions>
        </>
      )}
    </li>
  );
}

/** Every recommendation is the human's call; Continue waits until none is undecided. */
export function ToolsStep(p: ToolsStepProps) {
  const recs = p.discover.recommendations;
  const left = p.discover.undecided.length;
  return (
    <section data-setup-step="tools" className="flex flex-col gap-3">
      <Heading>{SETUP_COPY.toolsTitle}</Heading>
      <Note>{SETUP_COPY.toolsIntro}</Note>
      {recs.length === 0 ? (
        <Note>{SETUP_COPY.noRecs}</Note>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {recs.map((r) => <ToolRow key={r.id} rec={r} p={p} />)}
        </ul>
      )}
      {p.error && <SetupErrorLine error={p.error} />}
      <StepFooter data-setup-footer="">
        {left > 0 && <p className="m-0 mr-auto text-label text-ink-2">{SETUP_COPY.leftToDecide(left)}</p>}
        <Button variant="primary" disabled={left > 0 || p.busy} onClick={p.onContinue}>{SETUP_COPY.continue}</Button>
      </StepFooter>
    </section>
  );
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function ReviewCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-md border border-line p-4">
      <h4 className="m-0 text-caption font-semibold uppercase tracking-wide text-ink-2">{title}</h4>
      {children}
    </div>
  );
}
const Chips = ({ items }: { items: string[] }) =>
  items.length === 0 ? <Note>{SETUP_COPY.none}</Note> : (
    <div className="flex flex-wrap gap-2">{items.map((x, i) => <Badge key={`${i}-${x}`} tone="accent" className="max-w-full">{x}</Badge>)}</div>
  );
const ReviewLine = ({ label, children }: { label: string; children: ReactNode }) => (
  <p className="m-0 text-label text-ink-2"><span className="font-medium text-ink">{`${label}:`}</span> {children}</p>
);

/** What the interview and the Tools step settled, one card each: About (every value, the defaulted ones too), Never, Workflows, Tools. */
export function ReviewCards({ review: r, git }: { review: Review; git: boolean }) {
  return (
    <div data-review-cards className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <ReviewCard title={SETUP_COPY.reviewAbout}>
        <Chips items={r.goals} />
        <ReviewLine label={SETUP_COPY.metrics}>{r.metrics.join(", ") || SETUP_COPY.none}</ReviewLine>
        <ReviewLine label={SETUP_COPY.cadence}>{cap(r.cadence) || SETUP_COPY.none}</ReviewLine>
        <ReviewLine label={SETUP_COPY.harness}>{r.harness ? SETUP_COPY.harnessLabels[r.harness] ?? r.harness : SETUP_COPY.automatic}</ReviewLine>
        <ReviewLine label={SETUP_COPY.limits}>{r.constraints.join(", ") || SETUP_COPY.none}</ReviewLine>
        {git && <ReviewLine label={SETUP_COPY.githubRepo}>{r.repo || SETUP_COPY.originDefault}</ReviewLine>}
        {/* An empty answer is efk's default, REVIEWED. */}
        <ReviewLine label={SETUP_COPY.merge}>{SETUP_COPY.mergeLabels[r.merge || "REVIEWED"] ?? r.merge}</ReviewLine>
      </ReviewCard>
      <ReviewCard title={SETUP_COPY.reviewNever}>
        {r.never.length ? <Chips items={r.never} /> : <Note>{SETUP_COPY.neverEmpty}</Note>}
      </ReviewCard>
      <ReviewCard title={SETUP_COPY.reviewWorkflows}>
        {r.workflows.length === 0 ? (
          <Note>{SETUP_COPY.none}</Note>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {r.workflows.map((wf, i) => (
              <li key={`${i}-${wf.name}`} className="flex flex-col gap-0.5">
                <p className="m-0 text-body font-medium text-ink">{wf.name}</p>
                <Note>{wf.chain.join(" → ")}</Note>
              </li>
            ))}
          </ul>
        )}
      </ReviewCard>
      <ReviewCard title={SETUP_COPY.reviewTools}>
        <Note>{SETUP_COPY.toolsCount(r.added, r.declined)}</Note>
      </ReviewCard>
    </div>
  );
}

/** Review, then the kind: Code (a git repo) or Folder (plain files). Code is offered only when the folder is a git repo. */
export function CreateStep({ git, mode, review, busy, error, onMode, onCreate }: Shared & { git: boolean; mode: Mode | null; review?: Review; onMode?: (m: Mode) => void; onCreate?: () => void }) {
  return (
    <section data-setup-step="create" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <Heading>{SETUP_COPY.reviewTitle}</Heading>
        <Note>{SETUP_COPY.reviewLead}</Note>
      </div>
      {review && <ReviewCards review={review} git={git} />}
      <div className="flex flex-col gap-2">
        <p id="setup-kind" className="m-0 text-label font-semibold text-ink">{SETUP_COPY.kindQuestion}</p>
        <ToggleGroup type="single" aria-labelledby="setup-kind" value={mode ?? ""} onValueChange={onlyNonEmpty((v) => onMode?.(v as Mode))} className="grid grid-cols-2 gap-3">
          <ToggleGroupItem value="code" disabled={!git} className="h-auto flex-col items-start rounded-md p-4 text-left">
            <span className="font-semibold">{SETUP_COPY.code}</span>
            <span className="text-label font-normal">{SETUP_COPY.codeDesc}</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="folder" className="h-auto flex-col items-start rounded-md p-4 text-left">
            <span className="font-semibold">{SETUP_COPY.folder}</span>
            <span className="text-label font-normal">{SETUP_COPY.folderDesc}</span>
          </ToggleGroupItem>
        </ToggleGroup>
        {!git && <Note>{SETUP_COPY.notGit}</Note>}
      </div>
      {error && <SetupErrorLine error={error} />}
      <StepFooter>
        <Button variant="primary" disabled={!mode} loading={busy} onClick={onCreate}>{SETUP_COPY.createFactory}</Button>
      </StepFooter>
    </section>
  );
}

/** Add the factory to EFK (a daemon install), then open it. After an install that is not listed yet, only Check again. */
export function RegisterStep({ created, added, busy, error, onRegister, onCheck }: Shared & { created?: InitResult; /** EFK added it, but the list does not show it yet. */ added?: boolean; onRegister?: () => void; onCheck?: () => void }) {
  return (
    <section data-setup-step="register" className="flex flex-col gap-3">
      {created && (
        <div role="status" data-note="ok" className="flex flex-col gap-1 rounded-lg bg-ok-fill p-4 text-label text-ok-ink">
          <span className="font-semibold">{SETUP_COPY.created}</span>
          <span>{created.harnesses?.length ? SETUP_COPY.rolesRun(created.harnesses) : SETUP_COPY.noHarness}</span>
        </div>
      )}
      <Note>{SETUP_COPY.registerIntro}</Note>
      {error && <SetupErrorLine error={error} />}
      <StepFooter>
        {added ? (
          <Button variant="primary" loading={busy} onClick={onCheck}>{SETUP_COPY.checkAgain}</Button>
        ) : (
          <Button variant="primary" loading={busy} onClick={onRegister}>{SETUP_COPY.addToEfk}</Button>
        )}
      </StepFooter>
    </section>
  );
}

/**
 * The unsent-work bar (D4b): asked to close the window or to choose another folder with work in the wizard, a warning strip
 * above the step offers Keep editing or the way out, and the step below it is inert until one is chosen. Focus goes to
 * Keep editing when the bar opens (the inert step would drop it to the page) and back where it was when Keep editing closes it.
 */
export function LeaveGuard({ confirm, onKeep, onLeave, children }: { confirm: false | "close" | "folder"; onKeep?: () => void; onLeave?: () => void; children: ReactNode }) {
  const folder = confirm === "folder";
  const bar = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLElement | null>(null); // where focus was in the step, which goes inert under the bar
  const shown = useRef(false);
  useEffect(() => {
    if (confirm) {
      shown.current = true;
      bar.current?.querySelector("button")?.focus(); // Keep editing, the safe choice
    } else if (shown.current) {
      shown.current = false;
      if (last.current?.isConnected) last.current.focus();
    }
  }, [confirm]);
  return (
    <>
      {confirm && (
        <div ref={bar} role="alert" className="flex items-center gap-3 rounded-md border border-warn-ink bg-warn-fill p-3">
          <p className="m-0 min-w-0 flex-1 text-label text-ink">{folder ? SETUP_COPY.folderDirty : SETUP_COPY.closeDirty}</p>
          <Button variant="secondary" size="sm" onClick={onKeep}>{SETUP_COPY.keepEditing}</Button>
          <Button variant="ghost" size="sm" onClick={onLeave}>{folder ? SETUP_COPY.folderAnyway : SETUP_COPY.closeAnyway}</Button>
        </div>
      )}
      {/* The step fills the window's body, so a short step's footer (mt-auto) sits at the bottom, not under its text. */}
      <div inert={Boolean(confirm)} onFocusCapture={(e) => { last.current = e.target as HTMLElement; }} className="flex flex-1 flex-col [&>section]:flex-1">{children}</div>
    </>
  );
}

export type SetupBridge = { call: Call; pick: () => Promise<string | null>; onOpened: (id: string) => void };

/** The live New factory window: one state object, the helpers of `setup.ts` for every transition, and the steps above as views, inside the modal. */
/** `pack`: Use this pack. The folder pick installs the pack into a fresh folder, and a pack always starts at the picker. */
export function SetupWizard({ call, pick, onOpened, pack, onClose }: SetupBridge & { pack?: { id: string; name: string }; onClose: () => void }) {
  const [s, setS] = useState<WizardState>(() => initialState(pack ? null : lastRoot));
  const running = useStore(inflightStore);
  // The state lags a render behind: this ref is what keeps a click and an effect from running two actions at once.
  const working = useRef(false);
  const latest = useRef(s); latest.current = s; // read the newest state, not a render closure
  const root = s.root ?? "";
  const { view } = s;

  const enter = (v: View) => setS((x) => enterView(x, keepRows(x.view, v)));
  const start = (pending: string | null = null) => {
    working.current = true;
    setS((x) => ({ ...x, busy: true, pending, error: null }));
  };
  const stop = () => {
    working.current = false;
    setS((x) => ({ ...x, busy: false, pending: null }));
  };

  /** Runs a helper that returns the next view. A recommendation's id spins its row, and an audit warning is shown on the row rather than as an error. */
  async function act(fn: () => Promise<View>, id?: string) {
    if (working.current) return;
    start(id ?? null);
    try {
      enter(await fn());
      if (id) setS((x) => withoutWarning(x, id));
    } catch (e) {
      const err = setupError(e);
      if (id && err.code === "SKILL_AUDIT_WARNINGS" && err.warnings) setS((x) => ({ ...x, warnings: { ...x.warnings, [id]: err.warnings ?? [] } }));
      else setS((x) => ({ ...x, error: err }));
    } finally {
      stop();
    }
  }

  /** Picking a folder: its canonical root, probe and first view arrive together; on a failure the previous root and view stay. */
  async function enterFolder(find: () => Promise<{ root: string; probe: SetupProbe; view: View }>) {
    if (working.current) return;
    start();
    try {
      const l = await find();
      setS((x) => enterView({ ...x, root: l.root, probe: l.probe }, l.view));
    } catch (e) {
      setS((x) => ({ ...x, error: setupError(e) }));
    } finally {
      stop();
    }
  }
  async function choose() {
    if (working.current) return;
    try {
      let path: string | null;
      try {
        path = await pick();
      } catch (e) {
        setS((x) => ({ ...x, error: setupError(e) }));
        return;
      }
      if (!path) return;
      if (pack) await enterFolder(async () => ({ root: path, ...(await startFromPack(call, path, pack.id)) }));
      else await enterFolder(() => load(call, path));
    } finally {
      // A cancelled or failed picker never leaves the unsent-work bar, or the inert step under it, behind.
      setS((x) => ({ ...x, confirmClose: false }));
    }
  }

  /** The one way out (D4b): close the window or choose another folder. Busy is never skipped; `force` skips only the dirty check. */
  const requestLeave = (what: "close" | "folder", force = false) => {
    const x = latest.current;
    const a = closeAction({ busy: x.busy || working.current, dirty: !force && isDirty(x) });
    if (a === "close") { if (what === "close") onClose(); else void choose(); }
    if (a === "confirm") setS((y) => ({ ...y, confirmClose: what }));
  };
  const requestClose = (force = false) => requestLeave("close", force);

  // Reopening the sheet resumes at the folder picked last, without the picker (StrictMode runs this effect twice).
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current || !lastRoot || pack) return;
    booted.current = true;
    const at = lastRoot;
    void enterFolder(async () => ({ root: at, ...(await resume(call, at)) }));
  }, []);

  // A follow-up run that outlived the sheet: show it running, and move on when it ends.
  useEffect(() => {
    if (view.kind !== "follow-up" || !s.root || s.busy || working.current) return;
    const p = inflight.get(followUpKey(s.root, view.workflow));
    if (p) void act(() => p);
  }, [view, s.root, s.busy, running]);

  // The schedule preview: once the cron stops changing, ask efk what it means. Nothing else computes cron.
  useEffect(() => {
    if (view.kind !== "question" || !isScheduleQuestion(view.question) || !s.root || !s.cron.trim()) return;
    let cancelled = false;
    const at = s.root;
    const timer = setTimeout(() => {
      previewSchedule(call, at, s.cron.trim(), s.zone.trim())
        .then((p) => { if (!cancelled) setS((x) => ({ ...x, preview: p, previewError: null })); })
        .catch((e) => { if (!cancelled) setS((x) => ({ ...x, preview: null, previewError: remediationFor(setupError(e)) })); });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, s.root, s.cron, s.zone]);

  /** Add to EFK and open (or Check again): the registry id arrives, the sheet closes and the window goes to its Inbox. */
  async function openWith(find: () => Promise<string>) {
    if (working.current) return;
    start();
    try {
      const id = await find();
      rememberRoot(null);
      onOpened(id);
    } catch (e) {
      const err = setupError(e);
      setS((x) => ({ ...x, error: err, added: x.added || err.code === "SETUP_NOT_LISTED" }));
    } finally {
      stop();
    }
  }
  const open = (id: string) => { rememberRoot(null); onOpened(id); };

  const common = { busy: s.busy, error: s.error };
  let step: ReactNode;
  switch (view.kind) {
    case "pick":
      step = <FolderStep {...common} onChoose={() => void choose()} />;
      break;
    case "registered":
      step = <RegisteredStep name={view.name} onOpen={() => open(view.id)} />;
      break;
    case "question": {
      const q = view.question;
      step = (
        <QuestionStep
          key={q.id}
          question={q}
          value={s.answer}
          cron={s.cron}
          zone={s.zone}
          preview={s.preview}
          previewError={s.previewError}
          {...common}
          onValue={(v) => setS((x) => ({ ...x, answer: v }))}
          onCron={(v) => setS((x) => ({ ...x, cron: v, preview: null, previewError: null }))}
          onZone={(v) => setS((x) => ({ ...x, zone: v, preview: null, previewError: null }))}
          onNext={() => void act(() => answer(call, root, q, answerToSend(s, q)))}
          onSkip={() => void act(() => answer(call, root, q, ""))}
          onNone={() => void act(() => answer(call, root, q, "none"))}
        />
      );
      break;
    }
    case "workflow":
      step = (
        <WorkflowStep
          form={s.form}
          taken={view.taken}
          formError={s.formError}
          {...common}
          onForm={(f) => setS((x) => ({ ...x, form: f, formError: null }))}
          onSave={() => {
            const problem = workflowFormError(s.form);
            if (problem) setS((x) => ({ ...x, formError: problem }));
            else void act(() => saveWorkflow(call, root, s.form, view.taken));
          }}
          onCancel={() => void act(() => cancelWorkflow(call, root))}
        />
      );
      break;
    case "follow-up":
      step = (
        <FollowUpStep
          workflow={view.workflow}
          name={view.name}
          running={running.has(followUpKey(root, view.workflow))}
          {...common}
          onAsk={() => void act(() => followUp(call, root, view.workflow))}
          onSkip={() => void act(() => skipFollowUp(call, root, view.workflow))}
        />
      );
      break;
    case "finish":
      step = (
        <FinishStep
          names={view.names}
          {...common}
          onAdd={() => void act(() => addWorkflow(call, root))}
          onFinish={() => void act(() => finish(call, root))}
        />
      );
      break;
    case "tools":
      step = (
        <ToolsStep
          discover={view.discover}
          mcpOpen={s.mcpOpen}
          command={s.command}
          warnings={s.warnings}
          pending={s.pending}
          {...common}
          onAdd={(r) => (r.kind === "mcp" ? setS((x) => ({ ...x, mcpOpen: r.id, command: "" })) : void act(() => decide(call, root, r.id, { add: true }), r.id))}
          onDecline={(r) => void act(() => decide(call, root, r.id, { add: false }), r.id)}
          onCommand={(v) => setS((x) => ({ ...x, command: v }))}
          onAddServer={(r) => void act(() => decide(call, root, r.id, { add: true, command: s.command.trim() }), r.id)}
          onAddAnyway={(r) => void act(() => decide(call, root, r.id, { add: true, acceptWarnings: true }), r.id)}
          onContinue={() => void act(() => reviewView(call, root, view.discover.recommendations))}
        />
      );
      break;
    case "create":
      step = (
        <CreateStep
          git={s.probe?.git ?? false}
          mode={s.mode}
          review={view.review}
          {...common}
          onMode={(m) => setS((x) => ({ ...x, mode: m }))}
          onCreate={() => { if (s.mode) void openWith(() => createAndRegister(call, root, s.mode as Mode, s.probe?.interview ?? false, enter)); }}
        />
      );
      break;
    case "register":
      step = <RegisterStep created={view.created} added={s.added} {...common} onRegister={() => void openWith(() => register(call, root))} onCheck={() => void openWith(() => listedId(call, root))} />;
      break;
  }
  return (
    <WizardModal
      title={SETUP_COPY.modalTitle}
      subtitle={view.kind !== "pick" && s.root
        ? <RootLine root={s.root} busy={s.busy} onChoose={() => requestLeave("folder")} />
        : pack ? `Starting from: ${pack.name}` : undefined}
      rail={<Stepper current={stageOf(view)} />}
      onClose={() => requestClose()}
    >
      <div data-setup-wizard className="flex min-h-full flex-col gap-5 break-words">
        <LeaveGuard
          confirm={s.confirmClose}
          onKeep={() => setS((x) => ({ ...x, confirmClose: false }))}
          onLeave={() => { if (s.confirmClose) requestLeave(s.confirmClose, true); }}
        >
          {step}
        </LeaveGuard>
      </div>
    </WizardModal>
  );
}
