// Needs-you actions: the argv each action sends to the Rust `run_action` allowlist, the approval
// binding (token read before and after the details), and a tiny run-state store. Pure: no React.

export type Call = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
export type ActionError = { code: string; message: string; remediation?: string };
export type PendingRow = { id: string; what: string; token?: string; task_id?: string };
export type ConfigChange = { path: string; from: unknown; to: unknown };
export type PlanTask = { id: string; role?: string; description?: string; depends_on?: string[] };
export type PlanReview = { verdict?: string; blocker_count?: number; note_count?: number; reviewer_model?: string };
export type PlanFinding = { id: string; text: string; line?: number; severity?: string; recommendation?: string };
export type PlanShow = {
  title?: string;
  plan: { id: string; tasks: PlanTask[]; tier?: string; context?: string };
  status?: string;
  /** Live board status per plan-local task id (absent before the task is queued). */
  tasks?: Record<string, string>;
  review?: PlanReview;
  blockers?: PlanFinding[];
  /** Non-blocker review findings (efk ≥ G3); absent otherwise. */
  notes?: PlanFinding[];
  /** Plan revision (efk ≥ G3; only when revised). */
  revision?: number;
  /** Review before the one being re-reviewed (the plan was revised; its review is pending). */
  prior_review?: PlanReview;
  prior_blockers?: PlanFinding[];
  prior_notes?: PlanFinding[];
  /** The findings blob for the shown review is missing or damaged. */
  findings_unavailable?: boolean;
};
/** `task show` `plan` object (efk ≥ G2): the task's stored plan; absent when none or older efk. */
export type TaskPlan = {
  id: string;
  title?: string;
  status?: string;
  tier?: string;
  context?: string;
  review?: PlanReview;
  tasks?: Record<string, string>;
  task_list?: PlanTask[];
  blockers?: PlanFinding[];
  notes?: PlanFinding[];
  prior_review?: PlanReview;
  prior_blockers?: PlanFinding[];
  prior_notes?: PlanFinding[];
  findings_unavailable?: boolean;
};

export const MAX_REASON = 500;

/** Item kinds the Needs you list can carry; only these have actions. */
export type ActionKind = "plan" | "plan-blocked" | "plan-stuck" | "effect" | "config" | "killswitch" | "task" | "release";
export type RoutineKind = "routine-approve" | "routine-resume";
export type ItemRef = { id: string; kind: string; title: string; task_id?: string };

export function actionKind(it: ItemRef): ActionKind | "improve" | null {
  switch (it.kind) {
    case "plan": case "plan-blocked": case "plan-stuck": case "effect": case "config": case "killswitch": case "task": case "release": return it.kind;
    case "improve": return "improve";
    default: return null;
  }
}

const strip = (id: string, prefix: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
/** Plan id of a `plan:` / `plan-blocked:` decision id (other ids unchanged). */
export const planIdOf = (id: string) => strip(strip(id, "plan-blocked:"), "plan:");
/** Task id of a `release:<task>` decision id (other ids unchanged). */
export const releaseTaskIdOf = (id: string) => strip(id, "release:");
/** argv for `plan show <id>` (id already stripped). */
export const planShowArgv = (pid: string) => ["plan", "show", pid];
const planId = planIdOf;

export function normalizeError(err: unknown): ActionError {
  const e = (err ?? {}) as Record<string, unknown>;
  const code = typeof e.code === "string" ? e.code : typeof e.error_code === "string" ? e.error_code : "COMMAND_FAILED";
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "The command failed.";
  return { code, message, remediation: typeof e.remediation === "string" ? e.remediation : undefined };
}

/** `stdin` carries a routine file body for `routine add|edit --file -`; omitted otherwise. */
export const runAction = (call: Call, factory: string, argv: string[], stdin?: string) =>
  call("run_action", stdin === undefined ? { id: factory, argv } : { id: factory, argv, stdin });

/** Argv for the approval of an item. The token is T1 from the binding; `--via app` is added in Rust. */
export function approveArgv(it: ItemRef, token: string): string[] {
  switch (it.kind) {
    case "plan": return ["plan", "approve", strip(it.id, "plan:"), "--confirm", token];
    case "effect": return ["approve", it.id, "--confirm", token];
    case "config": return ["apply", "--confirm", token];
    case "routine-approve": return ["routine", "approve", strip(it.id, "routine:"), "--confirm", token];
    case "routine-resume": return ["routine", "resume", strip(it.id, "routine:"), "--confirm", token];
    default: return ["killswitch", "off", "--confirm", token];
  }
}

/** `plan revise <id> [--note N]`: sends a review-blocked plan back to the planner. Never approves. */
export const reviseArgv = (it: ItemRef, note = ""): string[] =>
  note.trim() ? ["plan", "revise", planId(it.id), "--note", note.trim()] : ["plan", "revise", planId(it.id)];
/** An optional note: blank is fine, otherwise the reason limits apply. */
export const noteError = (n: string): string | null => (n.trim() === "" ? null : reasonError(n));
/** The planner task `efk plan revise` queues: revise-<plan>-r<n>[-<k>].plan. */
export const isRevisionTask = (id: string) => /^revise-.+-r\d+(-\d+)?\.plan$/.test(id);

export const rejectArgv = (it: ItemRef): string[] => ["plan", "reject", planId(it.id)];
/** A plan-stuck decision unblocks its review task (`task_id`), never an id built from the plan id. */
export const unblockArgv = (it: ItemRef): string[] => ["unblock", it.task_id ?? it.id];
export const improveCommand = (it: ItemRef, token = "<token>") => `efk improve promote ${strip(it.id, "improve:")} --confirm ${token}`;

/** Cancel (plain confirm, no code): carries the status the dialog showed. */
export const cancelArgv = (taskId: string, status: string): string[] => ["cancel", taskId, "--expect-status", status];

export const requeueArgv = (taskId: string): string[] => ["requeue", taskId];
export const releaseArgv = (taskId: string): string[] => ["release", taskId];
export const taskShowArgv = (taskId: string): string[] => ["task", "show", taskId];
export const taskLogArgv = (taskId: string, runId?: string): string[] => (runId ? ["task", "log", taskId, "--run", runId] : ["task", "log", taskId]);

// ---- daemon, killswitch, workers ----

export const daemonStatusArgv = (): string[] => ["daemon", "status"];
export const daemonInstallArgv = (): string[] => ["daemon", "install"];
export const daemonUninstallArgv = (): string[] => ["daemon", "uninstall"];
export const killswitchOnArgv = (reason: string): string[] => ["killswitch", "on", "--reason", reason.trim()];
export const effectiveConfigArgv = (): string[] => ["config", "show"];

export type FactoryControls = { daemon: { installed: boolean; running: boolean }; killswitch: boolean; maxWorkers: number | null };

/** Reads daemon status, the killswitch (a `killswitch` row in `pending`) and limits.max_workers. */
export async function loadControls(call: Call, factory: string): Promise<FactoryControls> {
  const [d, pending, cfg] = await Promise.all([
    runAction(call, factory, daemonStatusArgv()),
    readPending(call, factory),
    runAction(call, factory, effectiveConfigArgv()),
  ]);
  const ds = (d ?? {}) as { installed?: unknown; running?: unknown };
  const n = (cfg as { limits?: { max_workers?: unknown } } | null)?.limits?.max_workers;
  return {
    daemon: { installed: ds.installed === true, running: ds.running === true },
    killswitch: pending.some((r) => r.id === "killswitch"),
    maxWorkers: typeof n === "number" ? n : null,
  };
}

/** The reason box: trimmed, 1..500 chars (the same bounds Rust enforces). */
export const reasonError = (r: string): string | null => {
  const n = r.trim().length;
  return n === 0 ? "Enter a reason." : n > MAX_REASON ? `Keep it under ${MAX_REASON} characters.` : null;
};

// ---- task actions by state (mirrors what the Go verbs accept) ----

export type TaskAction = "requeue" | "unblock" | "release" | "cancel";
const TASK_ACTION_FROM: Record<TaskAction, string[]> = {
  requeue: ["verified_fail", "blocked"],
  unblock: ["blocked", "blocked_human"],
  release: ["verified_pass"],
  cancel: ["queued", "claimed", "submitted", "verified_pass", "verified_fail", "blocked", "blocked_human"],
};
export const taskActionsFor = (status: string): TaskAction[] =>
  (["requeue", "unblock", "release", "cancel"] as const).filter((a) => TASK_ACTION_FROM[a].includes(status));

export type TaskRun = {
  run_id: string;
  started_at: string;
  outcome: string;
  gate_cached?: Record<string, string> | null;
  model?: string;
  model_source?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd?: number | null;
  price_table?: string;
  usage_source?: string;
};

/** Run-row usage suffix: priced, unpriceable (tokens, no cost) or no usage (none / absent). */
export function runUsageText(r: TaskRun): string {
  if (r.usage_source === undefined || r.usage_source === "none") return "usage unknown";
  const tokens = `${(r.input_tokens ?? 0).toLocaleString("en-US")} in / ${(r.output_tokens ?? 0).toLocaleString("en-US")} out tokens`;
  if (typeof r.cost_usd === "number") return `${tokens} · $${r.cost_usd.toFixed(6)} est.`;
  return `${tokens} · cost unavailable`;
}
export type TaskShow = { id: string; status: string; attempt: number; last_error: string; runs: TaskRun[]; plan?: TaskPlan; auto_approve?: TaskAutoApprove };
export type TaskLog = { run_id: string; worker_log: string; result: unknown; truncated: boolean };

/** "2026-11-18T18:09:46Z" -> "2026-11-18 18:09:46 UTC" (RFC 3339 UTC in, stable text out). */
export const fmtStarted = (at: string) => at.replace("T", " ").replace("Z", " UTC");

// ---- release: step 1, approval (same pending-read-twice binding), then release again ----

/** The pending effect entry whose task_id equals this task exactly (never a prefix match). */
export async function findReleaseEffect(call: Call, factory: string, taskId: string): Promise<ItemRef | null> {
  const row = (await readPending(call, factory)).find((r) => r.id.startsWith("effect:") && r.task_id === taskId);
  return row ? { id: row.id, kind: "effect", title: `merge of ${taskId}` } : null;
}

export type ReleaseState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "approval"; item: ItemRef }
  | { status: "success" }
  | { status: "error"; error: ActionError };

export function createReleaseFlow(call: Call, factory: string, taskId: string, onSuccess: () => Promise<unknown> | void) {
  const store = createStore<ReleaseState>({ status: "idle" });
  let inflight = false;
  async function release(): Promise<void> {
    try {
      await runAction(call, factory, releaseArgv(taskId));
    } catch (err) {
      const e = normalizeError(err);
      if (e.code !== "APPROVAL_REQUIRED") return void store.set({ status: "error", error: e });
      try {
        const item = await findReleaseEffect(call, factory, taskId);
        store.set(item ? { status: "approval", item } : { status: "error", error: { code: "ACTION_GONE", message: "No approval is waiting for this task.", remediation: "Refresh the board and try again." } });
      } catch (err2) {
        store.set({ status: "error", error: normalizeError(err2) });
      }
      return;
    }
    store.set({ status: "success" });
    try { await onSuccess(); } catch { /* the next poll refetches */ }
  }
  async function run(): Promise<void> {
    if (inflight) return;
    inflight = true;
    store.set({ status: "pending" });
    try { await release(); } finally { inflight = false; }
  }
  return {
    store,
    /** Step 1. */
    start: run,
    /** After Approve: run release again to execute the merge. */
    finish: run,
    /** No / Escape: back to idle, nothing runs. */
    dismiss() { if (store.get().status === "approval") store.set({ status: "idle" }); },
  };
}

// ---- run state ----

export type RunState = { status: "idle" } | { status: "pending" } | { status: "success" } | { status: "error"; error: ActionError };

export function createStore<S>(initial: S) {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set(next: S) { state = next; subs.forEach((f) => f()); },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}

/** Runs one command at a time: a second `run` while one is in flight does nothing (AC-5). */
export function createRunner(call: Call, factory: string, onSuccess: () => Promise<unknown> | void) {
  const store = createStore<RunState>({ status: "idle" });
  let inflight = false;
  async function run(argv: string[]): Promise<boolean> {
    if (inflight) return false;
    inflight = true;
    store.set({ status: "pending" });
    try {
      await runAction(call, factory, argv);
    } catch (err) {
      store.set({ status: "error", error: normalizeError(err) });
      inflight = false;
      return false;
    }
    store.set({ status: "success" });
    try { await onSuccess(); } catch { /* the next poll refetches */ }
    inflight = false;
    return true;
  }
  return { store, run, reset: () => store.set({ status: "idle" }) };
}

// ---- approval binding ----

export type RoutineDetail = { id: string; schedule: string; timezone: string; tier: string; text?: string; tasks?: PlanTask[] };
export type Details = { kind: "plan"; show: PlanShow } | { kind: "config"; changes: ConfigChange[] } | { kind: "routine"; show: RoutineDetail } | { kind: "none" };
export type Binding =
  | { status: "loading" }
  | { status: "ready"; token: string; details: Details }
  | { status: "changed" }
  | { status: "error"; error: ActionError };

/** The pending row's task_id for an overview effect item id (null when gone or not task-bound). */
export async function loadPendingTaskId(call: Call, factory: string, id: string): Promise<string | null> {
  return (await readPending(call, factory)).find((r) => r.id === id)?.task_id || null;
}

async function readPending(call: Call, factory: string): Promise<PendingRow[]> {
  const rows = await runAction(call, factory, ["pending"]);
  return Array.isArray(rows) ? (rows as PendingRow[]) : [];
}

async function readDetails(call: Call, factory: string, it: ItemRef): Promise<Details> {
  if (it.kind === "plan" || it.kind === "plan-blocked") return { kind: "plan", show: (await runAction(call, factory, ["plan", "show", planId(it.id)])) as PlanShow };
  if (it.kind === "config") {
    const rows = await runAction(call, factory, ["config", "diff"]);
    return { kind: "config", changes: Array.isArray(rows) ? (rows as ConfigChange[]) : [] };
  }
  if (it.kind === "routine-approve" || it.kind === "routine-resume") return { kind: "routine", show: (await runAction(call, factory, ["routine", "show", strip(it.id, "routine:")])) as RoutineDetail };
  return { kind: "none" };
}

/**
 * Reads `pending` (T1), then the details, then `pending` again (T2). Approve is only offered when
 * T1 == T2, so what the human saw is what the token binds to; otherwise the caller reloads.
 */
export async function loadBinding(call: Call, factory: string, it: ItemRef): Promise<Binding> {
  try {
    const t1 = (await readPending(call, factory)).find((r) => r.id === it.id)?.token;
    if (!t1) return { status: "error", error: { code: "ACTION_GONE", message: "This item is no longer waiting on you.", remediation: "Close this dialog; the list refreshes on its own." } };
    const details = await readDetails(call, factory, it);
    const t2 = (await readPending(call, factory)).find((r) => r.id === it.id)?.token;
    if (t2 !== t1) return { status: "changed" };
    return { status: "ready", token: t1, details };
  } catch (err) {
    return { status: "error", error: normalizeError(err) };
  }
}

export const canApprove = (b: Binding): b is Extract<Binding, { status: "ready" }> =>
  b.status === "ready" && (b.details.kind !== "config" || b.details.changes.length > 0);

/** Inbox gate (I-5): canApprove, and a plan additionally needs review PASS at the current revision. */
export function canApproveDecision(b: Binding): boolean {
  if (!canApprove(b)) return false;
  return b.details.kind !== "plan" || b.details.show.review?.verdict === "PASS";
}

/** Approval modal controller: load (and reload) the binding, then approve with T1 exactly once. */
export function createApproval(call: Call, factory: string, it: ItemRef, onSuccess: () => Promise<unknown> | void) {
  const binding = createStore<Binding>({ status: "loading" });
  const runner = createRunner(call, factory, onSuccess);
  let seq = 0;
  async function load() {
    const mine = ++seq;
    binding.set({ status: "loading" });
    const b = await loadBinding(call, factory, it);
    if (mine === seq) binding.set(b);
  }
  async function approve(): Promise<boolean> {
    const b = binding.get();
    if (!canApprove(b)) return false;
    return runner.run(approveArgv(it, b.token));
  }
  return { binding, runner, load, approve };
}

// ---- per-task auto-approve (`efk task auto-approve`; Rust allowlists it and adds --via app) ----

export const CEILINGS = ["reversible", "irreversible", "financial"] as const;
export type Ceiling = (typeof CEILINGS)[number];
export type TaskAutoApprove = { enabled: boolean; ceiling?: string; set_by?: string; set_at?: string; closed?: boolean };
/** Preview (no --confirm) result. `token` is null when the task is closed. */
export type AutoApprovePreview = {
  task_id: string; enabled: boolean; ceiling: string; closed: boolean; what: string; token: string | null;
  self_approve_applied?: Partial<Record<Ceiling, boolean>>; kinds_forced_false?: string[]; next?: string;
};

export const autoApproveArgv = (taskId: string, on: boolean, ceiling: Ceiling, token?: string): string[] => {
  const base = ["task", "auto-approve", taskId, on ? "on" : "off", ...(on ? ["--up-to", ceiling] : [])];
  return token ? [...base, "--confirm", token] : base;
};

/** Kinds not globally self-approvable (an absent kind counts as off). */
export const notGloballyOn = (p: AutoApprovePreview): Ceiling[] => CEILINGS.filter((k) => p.self_approve_applied?.[k] !== true);
/** The control shows only while some kind still needs the human; per-kind overrides do not change that. */
export const autoApproveVisible = (p: AutoApprovePreview): boolean => notGloballyOn(p).length > 0;
/** Default ceiling: the lowest level not globally on. */
export const defaultCeiling = (p: AutoApprovePreview): Ceiling => notGloballyOn(p)[0] ?? "reversible";

export type AutoApproveState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "confirm"; on: boolean; ceiling: Ceiling; what: string; token: string; notice?: string }
  | { status: "error"; error: ActionError };

/** Preview -> show `what` -> confirm with the returned token. A stale token re-previews instead of failing. */
export function createAutoApproveFlow(call: Call, factory: string, taskId: string, onDone: () => Promise<unknown> | void) {
  const store = createStore<AutoApproveState>({ status: "idle" });
  let inflight = false;
  async function preview(on: boolean, ceiling: Ceiling): Promise<void> {
    if (inflight) return;
    inflight = true;
    store.set({ status: "saving" });
    try {
      const p = (await runAction(call, factory, autoApproveArgv(taskId, on, ceiling))) as AutoApprovePreview;
      if (p.closed || !p.token) store.set({ status: "error", error: { code: "TASK_CLOSED", message: "Task is closed.", remediation: "Closed tasks cannot change auto-approve." } });
      else store.set({ status: "confirm", on, ceiling, what: p.what, token: p.token });
    } catch (err) {
      store.set({ status: "error", error: normalizeError(err) });
    } finally { inflight = false; }
  }
  async function confirm(): Promise<boolean> {
    const s = store.get();
    if (s.status !== "confirm" || inflight) return false;
    inflight = true;
    store.set({ status: "saving" });
    try {
      await runAction(call, factory, autoApproveArgv(taskId, s.on, s.ceiling, s.token));
    } catch (err) {
      inflight = false;
      const e = normalizeError(err);
      // The token binds the flag's revision: re-preview to get a fresh one and show what it now says.
      if (e.code === "APPROVAL_STALE") {
        await preview(s.on, s.ceiling);
        const n = store.get();
        if (n.status === "confirm") store.set({ ...n, notice: "That preview was out of date. Review the refreshed change and confirm again." });
      } else store.set({ status: "error", error: e });
      return false;
    }
    inflight = false;
    store.set({ status: "idle" });
    try { await onDone(); } catch { /* the next poll refetches */ }
    return true;
  }
  return { store, preview, confirm, cancel: () => store.set({ status: "idle" }) };
}
