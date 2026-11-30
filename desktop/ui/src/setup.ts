// New factory, in the app: argv for the Rust `setup_action` allowlist, the folder probe, and which
// step a folder is at. Pure: no React. Every rule lives in efk; this module only routes.
import { open } from "@tauri-apps/plugin-dialog";
import { normalizeError, type ActionError, type Call } from "./actions";
import { routinePreviewArgv, type RoutinePreview } from "./routines";
import { inboxHash } from "./routes";

export type SetupProbe = { root: string; name: string; git: boolean; interview: boolean; intent: boolean; config: boolean; registered_id: string | null };
export type Question = { id: string; pack: string; kind: "text" | "list"; field: string; text: string; choices?: string[]; optional?: boolean; why?: string };
export type InterviewNext = { done: false; question: Question } | { done: true; step: "workflow" | "clarify" | "done"; workflow?: string; intent_probed?: boolean };
export type Rec = { id: string; kind: "skill" | "mcp" | "catalogue"; name: string; source: string; why: string; ask: string; decision?: "undecided" | "accepted" | "declined" };
export type Discover = { recommendations: Rec[]; undecided: string[] };
export type WorkflowForm = { name: string; trigger: string; steps: string[]; doneWhen: string };
export type Mode = "code" | "folder";
export type InitResult = { config: string; mode: Mode; harnesses?: string[] | null };
export type SetupError = ActionError & { warnings?: string[] };

export type View =
  | { kind: "pick" }
  | { kind: "registered"; id: string; name: string }
  | { kind: "question"; question: Question }
  | { kind: "workflow"; taken: string[] }
  /** workflow null = the intent-level pass (questions about the goals). */
  | { kind: "follow-up"; workflow: string | null; name: string }
  | { kind: "finish"; names: string[] }
  | { kind: "tools"; discover: Discover }
  | { kind: "create"; review?: Review }
  | { kind: "register"; created?: InitResult };

export const STAGES = ["Folder", "About", "Workflows", "Tools", "Create"] as const;
export type Stage = (typeof STAGES)[number];

/** Questions about a workflow (gap questions, its agent follow-ups) and the agent's questions about the goals belong to Workflows; every other question to About. */
export const isWorkflowQuestion = (q: Pick<Question, "id" | "field">) =>
  q.id.startsWith("wf.") || q.id.startsWith("llm.") || q.field === "workflow" || q.field.startsWith("workflow:");

export function stageOf(v: View): Stage {
  switch (v.kind) {
    case "pick": case "registered": return "Folder";
    case "question": return isWorkflowQuestion(v.question) ? "Workflows" : "About";
    case "workflow": case "follow-up": case "finish": return "Workflows";
    case "tools": return "Tools";
    default: return "Create";
  }
}

export const NO_FOLLOW_UP = '{"questions":[]}';

export const ARGV = {
  start: () => ["interview", "start"],
  next: () => ["interview", "next"],
  show: () => ["interview", "show"],
  answer: (id: string) => ["interview", "answer", id, "--stdin"],
  workflow: () => ["interview", "workflow", "-"],
  clarifyRun: (wf: string | null) => (wf ? ["interview", "clarify", "--workflow", wf, "--run"] : ["interview", "clarify", "--run"]),
  clarifySkip: (wf: string | null) => (wf ? ["interview", "clarify", "-", "--workflow", wf] : ["interview", "clarify", "-"]),
  done: () => ["interview", "done"],
  preview: (cron: string, zone: string) => routinePreviewArgv(cron, zone),
  discover: () => ["discover"],
  kitAdd: (id: string, o: { command?: string; acceptWarnings?: boolean } = {}) => [
    "kit", "add", id, ...(o.acceptWarnings ? ["--accept-warnings"] : []), ...(o.command ? ["--command", o.command] : []),
  ],
  kitDecline: (id: string) => ["kit", "decline", id],
  init: (mode: Mode) => ["init", "--mode", mode],
  register: () => ["daemon", "install"],
  packInstall: (id: string) => ["pack", "install", id],
};

export const runSetup = (call: Call, root: string, argv: string[], stdin?: string) =>
  call("setup_action", stdin === undefined ? { root, argv } : { root, argv, stdin });

export const probeFolder = async (call: Call, root: string) => (await call("setup_probe", { root })) as SetupProbe;

/** Native folder picker; null when the user cancels. */
export async function pickFolder(
  openDialog: (o: { directory: true; multiple: false; title: string }) => Promise<string | string[] | null> = open,
): Promise<string | null> {
  const r = await openDialog({ directory: true, multiple: false, title: "Choose the factory folder" });
  return typeof r === "string" ? r : null;
}

/** The bridge error plus the audit warnings a failed `kit add skill:` printed (`detail.warnings`). */
export function setupError(err: unknown): SetupError {
  const base = normalizeError(err);
  const detail = (err as { detail?: { warnings?: unknown } } | null)?.detail;
  const ws = Array.isArray(detail?.warnings) ? detail.warnings.filter((w): w is string => typeof w === "string") : null;
  return ws ? { ...base, warnings: ws } : base;
}

// ---- questions ----
export const isScheduleQuestion = (q: Pick<Question, "id">) => /^wf\.[a-z0-9-]+\.schedule$/.test(q.id);
/** List answers with choices are sent in the order picked, comma-separated; everything else as typed. */
export const answerText = (q: Pick<Question, "kind" | "choices">, v: string | string[]) => (Array.isArray(v) ? v.join(", ") : v);
export const machineZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// ---- workflow form ----
const chars = (s: string) => [...s].length;
export const emptyWorkflow = (): WorkflowForm => ({ name: "", trigger: "", steps: [""], doneWhen: "" });

/** efk's workflow id (`^[a-z0-9][a-z0-9-]{0,47}$`) from the name, unique among `taken` (efk replaces a same-id workflow). */
export function workflowId(name: string, taken: readonly string[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "");
  const cut = (n: number) => slug.slice(0, n).replace(/-+$/, "") || "workflow";
  const base = cut(45);
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = cut(48 - suffix.length) + suffix; // the whole id stays within efk's 48 characters
    if (!taken.includes(id)) return id;
  }
}

/** First problem with the form in efk's limits (internal/interview/workflow.go ValidateWorkflow), or null. */
export function workflowFormError(f: WorkflowForm): string | null {
  const steps = f.steps.map((s) => s.trim()).filter(Boolean);
  if (!f.name.trim()) return "Give the workflow a name.";
  if (chars(f.name.trim()) > 120) return "Keep the name under 120 characters.";
  if (!f.trigger.trim()) return "Say what starts it.";
  if (chars(f.trigger.trim()) > 200) return "Keep what starts it under 200 characters.";
  if (steps.length === 0) return "Add at least one step.";
  if (steps.length > 20) return "Use at most 20 steps.";
  if (steps.some((s) => chars(s) > 200)) return "Keep each step under 200 characters.";
  if (!f.doneWhen.trim()) return "Say when it is done.";
  if (chars(f.doneWhen.trim()) > 300) return "Keep when it is done under 300 characters.";
  return null;
}

/** The ONE workflow object `efk interview workflow -` reads (JSON is YAML). */
export function workflowBody(f: WorkflowForm, taken: readonly string[]): string {
  const name = f.name.trim();
  return JSON.stringify({
    id: workflowId(name, taken),
    name,
    trigger: f.trigger.trim(),
    steps: f.steps.map((s) => s.trim()).filter(Boolean).map((s) => ({ do: s })),
    done_when: f.doneWhen.trim(),
  });
}

// ---- flow (each returns the next view; the sheet renders it) ----
type Shown = { intent?: { workflows?: { id: string; name: string }[] } };
async function workflowsOf(call: Call, root: string) {
  const s = (await runSetup(call, root, ARGV.show())) as Shown;
  return s.intent?.workflows ?? [];
}

/** The view after an `interview next` reply; follow-up and finish read the workflow names. */
export async function route(call: Call, root: string, n: InterviewNext): Promise<View> {
  checkCli(n);
  if (!n.done) return { kind: "question", question: n.question };
  const wfs = await workflowsOf(call, root);
  if (n.step === "clarify" && n.workflow) return { kind: "follow-up", workflow: n.workflow, name: wfs.find((w) => w.id === n.workflow)?.name ?? n.workflow };
  if (n.step === "done" && !n.intent_probed) return { kind: "follow-up", workflow: null, name: "your goals" };
  if (n.step === "done") return { kind: "finish", names: wfs.map((w) => w.name) };
  return { kind: "workflow", taken: wfs.map((w) => w.id) };
}

/** "Add another workflow" from the finish view. */
export async function addWorkflow(call: Call, root: string): Promise<View> {
  return { kind: "workflow", taken: (await workflowsOf(call, root)).map((w) => w.id) };
}

const next = async (call: Call, root: string) => route(call, root, (await runSetup(call, root, ARGV.next())) as InterviewNext);
const tools = async (call: Call, root: string): Promise<View> => ({ kind: "tools", discover: (await runSetup(call, root, ARGV.discover())) as Discover });

/** Where a picked folder resumes: registered, then config, intent, interview in progress, fresh start. */
/** `next` from an efk older than the app (failed startup sync) has no `step`: say so instead of guessing. */
export function checkCli(n: InterviewNext): InterviewNext {
  if (n.done && n.step === undefined) {
    throw { code: "EFK_TOO_OLD", message: "The efk this app runs is older than the app. Quit and reopen EFK to update it, then try again." } satisfies ActionError;
  }
  return n;
}

export type Loaded = { root: string; probe: SetupProbe; view: View };

/** Picking a folder: the canonical root (from the probe) becomes the root of every later call. */
export async function load(call: Call, picked: string): Promise<Loaded> {
  const { probe, view } = await resume(call, picked);
  rememberRoot(probe.root);
  return { root: probe.root, probe, view };
}

/**
 * A folder whose interview already wrote intent.yaml resumes at Tools only when efk says the interview is done and its goals
 * pass is done. Anything else efk still has open (a question: an interview an older efk started was never asked the
 * code-factory questions, and an answer can change after `done`; a workflow's follow-up; the goals pass) goes through
 * `route`, like every other path (AC-18). efk's answer decides. A read of `next` that fails keeps the old route: Tools
 * reports what is wrong.
 */
async function pastInterview(call: Call, root: string, interview: boolean): Promise<View> {
  if (interview) {
    const n = (await runSetup(call, root, ARGV.next()).catch(() => null)) as InterviewNext | null;
    if (n && !(n.done && n.step === "done" && n.intent_probed)) return route(call, root, n);
  }
  return tools(call, root);
}

/**
 * Use this pack: seed a fresh folder's interview from a shared pack, then ask for its next question. A folder that
 * already has an interview, an intent, a config or a registration is refused before anything runs (efk refuses the
 * same, `MARKET_FOLDER_IN_USE`); the pack never overwrites an existing interview.
 */
export async function startFromPack(call: Call, root: string, id: string): Promise<{ probe: SetupProbe; view: View }> {
  const first = await probeFolder(call, root);
  if (first.registered_id || first.config || first.intent || first.interview) {
    throw {
      code: "MARKET_FOLDER_IN_USE",
      message: "This folder already has an interview or a factory.",
      remediation: "Install a pack into a folder with no interview, intent or factory yet: pick another folder.",
    } satisfies ActionError;
  }
  await runSetup(call, root, ARGV.packInstall(id));
  const n = (await runSetup(call, root, ARGV.next())) as InterviewNext;
  const probe = await probeFolder(call, root);
  rememberRoot(probe.root);
  return { probe, view: await route(call, root, n) };
}

export async function resume(call: Call, root: string): Promise<{ probe: SetupProbe; view: View }> {
  const probe = await probeFolder(call, root);
  if (probe.registered_id) return { probe, view: { kind: "registered", id: probe.registered_id, name: probe.name } };
  if (probe.config) return { probe, view: { kind: "register" } };
  if (probe.intent) return { probe, view: await pastInterview(call, root, probe.interview) };
  const n = (await runSetup(call, root, probe.interview ? ARGV.next() : ARGV.start())) as InterviewNext;
  return { probe, view: await route(call, root, n) };
}

export const answer = async (call: Call, root: string, q: Question, text: string) =>
  route(call, root, (await runSetup(call, root, ARGV.answer(q.id), text)) as InterviewNext);

export async function saveWorkflow(call: Call, root: string, f: WorkflowForm, taken: readonly string[]): Promise<View> {
  await runSetup(call, root, ARGV.workflow(), workflowBody(f, taken));
  return next(call, root);
}

/** In-flight `--run`s, keyed `${root}#${wf}`: they outlive the sheet (closing it unmounts the wizard). */
export const inflight = new Map<string, Promise<View>>();
const listeners = new Set<() => void>();
// useSyncExternalStore compares snapshots by identity: publish a new Set on every change.
let snapshot: ReadonlySet<string> = new Set();
const publish = () => { snapshot = new Set(inflight.keys()); listeners.forEach((f) => f()); };
export const inflightStore = {
  get: (): ReadonlySet<string> => snapshot,
  subscribe: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; },
};
/** The root picked last, so reopening the sheet resumes there without the picker. */
export let lastRoot: string | null = null;
export const rememberRoot = (r: string | null) => { lastRoot = r; };

export const followUpKey = (root: string, wf: string | null) => `${root}#${wf ?? "_intent"}`;

export function followUp(call: Call, root: string, wf: string | null): Promise<View> {
  const key = followUpKey(root, wf);
  const running = inflight.get(key);
  if (running) return running;
  const p = runSetup(call, root, ARGV.clarifyRun(wf))
    .then(() => next(call, root))
    .finally(() => { inflight.delete(key); publish(); });
  inflight.set(key, p);
  publish();
  return p;
}

export async function skipFollowUp(call: Call, root: string, wf: string | null): Promise<View> {
  await runSetup(call, root, ARGV.clarifySkip(wf), NO_FOLLOW_UP);
  return next(call, root);
}

export async function finish(call: Call, root: string): Promise<View> {
  await runSetup(call, root, ARGV.done());
  return tools(call, root);
}

export type Decision = { add: true; command?: string; acceptWarnings?: boolean } | { add: false };
export async function decide(call: Call, root: string, id: string, d: Decision): Promise<View> {
  await runSetup(call, root, d.add ? ARGV.kitAdd(id, d) : ARGV.kitDecline(id));
  return tools(call, root);
}

export type Review = {
  goals: string[]; never: string[]; metrics: string[]; constraints: string[]; cadence: string; harness: string; repo: string; merge: string;
  workflows: { name: string; chain: string[] }[]; added: number; declined: number;
};
type ShownIntent = {
  answers?: Record<string, string>;
  intent?: { goals?: string[]; never_without_me?: string[]; success_metrics?: string[]; constraints?: string[]; cadence?: string; harnesses?: string[];
    workflows?: { id: string; name: string; steps?: { do: string; human_decides?: boolean }[] }[] };
};
/** Everything the Create review shows (Sol S1, round 3): every About value, including the defaulted ones. */
export function reviewOf(show: ShownIntent, recs: Rec[]): Review {
  const i = show.intent ?? {};
  const a = show.answers ?? {};
  return {
    goals: i.goals ?? [],
    never: i.never_without_me ?? [],
    metrics: i.success_metrics ?? [],
    constraints: i.constraints ?? [],
    cadence: i.cadence ?? "",
    harness: (i.harnesses ?? [])[0] ?? "",
    repo: a["sdlc.repo"] ?? "",
    merge: a["sdlc.merge"] ?? "",
    workflows: (i.workflows ?? []).map((w) => ({ name: w.name, chain: (w.steps ?? []).map((s) => (s.human_decides ? `You: ${s.do}` : s.do)) })),
    added: recs.filter((r) => r.decision === "accepted").length,
    declined: recs.filter((r) => r.decision === "declined").length,
  };
}
export async function reviewView(call: Call, root: string, recs: Rec[]): Promise<View> {
  return { kind: "create", review: reviewOf((await runSetup(call, root, ARGV.show())) as ShownIntent, recs) };
}

export const preview = async (call: Call, root: string, cron: string, zone: string) =>
  (await runSetup(call, root, ARGV.preview(cron, zone))) as RoutinePreview;

export async function create(call: Call, root: string, mode: Mode): Promise<View> {
  return { kind: "register", created: (await runSetup(call, root, ARGV.init(mode))) as InitResult };
}

/** The registry id once the folder is listed: probes up to `tries` times, `gapMs` apart. Never re-installs. */
export async function listedId(
  call: Call, root: string, tries = 3, gapMs = 1000,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(gapMs);
    const p = await probeFolder(call, root);
    if (p.registered_id) return p.registered_id;
  }
  throw { code: "SETUP_NOT_LISTED", message: "EFK added the factory, but it is not in the list yet. Check again in a few seconds." } satisfies ActionError;
}

/** Registers the factory (`daemon install`, once) and returns its registry id. */
export async function register(call: Call, root: string, sleep?: (ms: number) => Promise<unknown>): Promise<string> {
  await runSetup(call, root, ARGV.register());
  return listedId(call, root, 3, 1000, sleep);
}

/** Create factory: `efk init`, then the install. `created` moves the wizard to Register first, so a failed install retries only the install (D5). */
export async function createAndRegister(call: Call, root: string, mode: Mode, interview: boolean, created: (v: View) => void, sleep?: (ms: number) => Promise<unknown>): Promise<string> {
  if (interview) await runSetup(call, root, ARGV.done()); // D5a: intent.yaml always matches the interview at Create
  created(await create(call, root, mode));
  try {
    return await register(call, root, sleep);
  } catch (e) {
    // The install may have registered the factory and still failed (or lost its reply): look before offering it again.
    const id = await listedId(call, root, 1, 0, sleep).catch(() => null);
    if (id) return id;
    throw e;
  }
}

/** One program name or path, no spaces or arguments: the characters of Go's `commandRe` (kitdiscovered.go) and Rust's `Val::Command`, which also refuse a leading dash. */
export const isMcpCommand = (v: string) => /^[A-Za-z0-9_./@+][A-Za-z0-9_./@+-]*$/.test(v) && v.length <= 4096;

/** "Cancel" on the form for another workflow: back to the finish view, read from efk (the interview did not change). */
export const cancelWorkflow = (call: Call, root: string): Promise<View> => next(call, root);

// ---- the wizard's state (the live component in screens/setup/SetupWizard.tsx owns one) ----
export type WizardState = {
  root: string | null;
  probe: SetupProbe | null;
  view: View;
  busy: boolean;
  /** The recommendation a running decision belongs to: its row spins, the others wait. */
  pending: string | null;
  error: SetupError | null;
  form: WorkflowForm;
  /** The form rule that failed on a save attempt; cleared on the next edit. */
  formError: string | null;
  /** The text typed, or the values picked in click order for a list question with choices. */
  answer: string | string[];
  cron: string;
  zone: string;
  preview: RoutinePreview | null;
  previewError: string | null;
  mcpOpen: string | null;
  command: string;
  warnings: Record<string, string[]>;
  mode: Mode | null;
  /** `daemon install` ran but the registry does not list the folder yet: only Check again is offered. */
  added: boolean;
  /** The unsent-work bar (D4b), asked for closing the window or for choosing another folder. */
  confirmClose: false | "close" | "folder";
  /** Unsent chip text by field id (D24, e.g. `about-goals`), so closing with a half-typed chip asks first. */
  drafts: Record<string, string>;
};

export const initialState = (root: string | null): WizardState => ({
  root, probe: null, view: { kind: "pick" }, busy: false, pending: null, error: null,
  form: emptyWorkflow(), formError: null, answer: "", cron: "", zone: "", preview: null, previewError: null,
  mcpOpen: null, command: "", warnings: {}, mode: null, added: false, confirmClose: false, drafts: {},
});

/**
 * The state after entering a view: everything per-step starts clean so a value typed for one step never
 * shows in the next of the same kind. The audit warnings survive only inside the tools step, where each
 * decision re-enters it. A new view also closes the unsent-work bar and drops the chip drafts. Create preselects the kind (D19): Code for a git folder (a kind the user already picked stays),
 * Folder otherwise, because a folder that is not a git repo can only be a Folder factory.
 */
export function enterView(s: WizardState, view: View): WizardState {
  const next: WizardState = {
    ...s, view, error: null, formError: null, answer: "", preview: null, previewError: null, added: false,
    mcpOpen: null, command: "", warnings: view.kind === "tools" ? s.warnings : {}, confirmClose: false, drafts: {},
  };
  switch (view.kind) {
    case "workflow": return { ...next, form: emptyWorkflow() };
    case "question": {
      const q = view.question;
      return {
        ...next,
        answer: q.kind === "list" && q.choices?.length ? [] : "",
        ...(isScheduleQuestion(q) ? { cron: "", zone: machineZone() || "" } : {}),
      };
    }
    case "create": return { ...next, mode: s.probe?.git ? (s.mode ?? "code") : "folder" };
    default: return next;
  }
}

/**
 * efk re-ranks its recommendations after every decision (a decided kit moves to the end, a new one can appear
 * in the middle), which would move the next row under the cursor. A tools view that replaces a tools view keeps
 * the rows where they were; a recommendation that appears later goes last. Any other pair of views passes through.
 */
export function keepRows(prev: View | null, next: View): View {
  if (prev?.kind !== "tools" || next.kind !== "tools") return next;
  const at = new Map(prev.discover.recommendations.map((r, i) => [r.id, i] as const));
  const rank = (r: Rec) => at.get(r.id) ?? at.size;
  // Array.prototype.sort is stable: the new rows keep efk's order among themselves.
  return { ...next, discover: { ...next.discover, recommendations: [...next.discover.recommendations].sort((a, b) => rank(a) - rank(b)) } };
}

/** A decided recommendation no longer shows its audit warnings. */
export const withoutWarning = (s: WizardState, id: string): WizardState => {
  const { [id]: _gone, ...rest } = s.warnings;
  return { ...s, warnings: rest };
};

/** The text `interview answer` gets for the question as the form holds it: `<cron> <zone>` for a schedule. */
export const answerToSend = (s: Pick<WizardState, "answer" | "cron" | "zone">, q: Question): string =>
  isScheduleQuestion(q) ? [s.cron.trim(), s.zone.trim()].filter(Boolean).join(" ") : answerText(q, s.answer);

export const closeAction = (x: { busy: boolean; dirty: boolean }): "ignore" | "confirm" | "close" => (x.busy ? "ignore" : x.dirty ? "confirm" : "close");
/**
 * Unsent work in the wizard (D4b, D24): typed drafts and the old forms' typed text from PR 1 on (Sol B1, round 4). That
 * includes the schedule question's cron and a zone the field did not start with (it starts at the machine's), and the
 * command typed into a Tools row's MCP box: none of them is in `answer`.
 */
export const isDirty = (s: Pick<WizardState, "view" | "answer" | "form" | "drafts" | "cron" | "zone" | "mcpOpen" | "command">): boolean =>
  Object.values(s.drafts).some((d) => d.trim() !== "") ||
  (s.view.kind === "question" && (isScheduleQuestion(s.view.question)
    ? s.cron.trim() !== "" || s.zone.trim() !== (machineZone() || "")
    : Array.isArray(s.answer) ? s.answer.length > 0 : s.answer.trim() !== "")) ||
  (s.view.kind === "workflow" && JSON.stringify(s.form) !== JSON.stringify(emptyWorkflow())) ||
  (s.view.kind === "tools" && s.mcpOpen !== null && s.command.trim() !== "");
// PR 2 adds the about case; PR 3c replaces the workflow case with the canvas case (the old form is gone).

/** Where the wizard sends the window once the factory is listed: its Inbox, where the config approval waits. */
export const openedHash = (id: string) => inboxHash(id);
