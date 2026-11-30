import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Call } from "./actions";
import {
  ARGV, STAGES, addWorkflow, answer, answerText, answerToSend, cancelWorkflow, closeAction, create, createAndRegister, decide, emptyWorkflow, enterView, finish, followUp, followUpKey, inflight, inflightStore, initialState, isDirty, isMcpCommand, isScheduleQuestion,
  keepRows, lastRoot, listedId, load, machineZone, openedHash, preview, register, rememberRoot, resume, reviewOf, reviewView, route, saveWorkflow, setupError, skipFollowUp, stageOf, startFromPack, withoutWarning, workflowBody, workflowFormError, workflowId,
  type Decision, type Discover, type InitResult, type InterviewNext, type Question, type Rec, type Review, type SetupProbe, type Stage, type View, type WizardState, type WorkflowForm,
} from "./setup";

const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ok = (over: Partial<WorkflowForm> = {}): WorkflowForm => ({ name: "n", trigger: "t", steps: ["s"], doneWhen: "d", ...over });

test("workflowId: a slug of the name, unique among taken (AC-15)", () => {
  expect(workflowId("Ship a PR!", [])).toBe("ship-a-pr");
  expect(workflowId("Ship a PR", ["ship-a-pr"])).toBe("ship-a-pr-2");
  expect(workflowId("Ship a PR", ["ship-a-pr", "ship-a-pr-2"])).toBe("ship-a-pr-3");
  expect(workflowId("!!!", [])).toBe("workflow");
  expect(workflowId("a".repeat(60), [])).toHaveLength(45);
  expect(workflowId("ab " + "c".repeat(42) + " d", []).endsWith("-")).toBe(false);
  for (const name of ["Ship a PR!", "!!!", "a".repeat(60), "ab " + "c".repeat(42) + " d", "  --Leading and trailing--  ", "Déjà vu"]) {
    expect(workflowId(name, [])).toMatch(ID);
  }
});

test("workflowId: cutting the slug never leaves a trailing dash, with or without a suffix", () => {
  // The dash is the 45th character: the cut must drop it.
  const dashAt45 = "ab " + "c".repeat(41) + " d";
  expect(workflowId(dashAt45, [])).toBe("ab-" + "c".repeat(41));
  // A suffix shortens the cut by its own length; the dash is then the 46th character.
  const dashAt46 = "ab " + "c".repeat(42) + " d";
  expect(workflowId(dashAt46, ["ab-" + "c".repeat(42)])).toBe("ab-" + "c".repeat(42) + "-2");
});

test("workflowId: the suffix keeps the whole id within efk's 48 characters, up to -101 (AC-15)", () => {
  const name = "a".repeat(60);
  const taken: string[] = [];
  for (let i = 0; i < 101; i++) taken.push(workflowId(name, taken));
  expect(taken[0]).toBe("a".repeat(45));
  expect(taken[1]).toBe("a".repeat(46) + "-2");
  expect(taken[8]).toBe("a".repeat(46) + "-9");
  expect(taken[9]).toBe("a".repeat(45) + "-10");
  expect(taken[99]).toBe("a".repeat(44) + "-100");
  expect(taken[100]).toBe("a".repeat(44) + "-101");
  expect(taken[100]).toHaveLength(48);
  expect(new Set(taken).size).toBe(101);
  for (const id of taken) expect(id).toMatch(ID);
});

test("workflowFormError: efk's limits, one copy per rule (AC-15)", () => {
  expect(workflowFormError({ name: "", trigger: "t", steps: ["s"], doneWhen: "d" })).toBe("Give the workflow a name.");
  expect(workflowFormError({ name: "n", trigger: "", steps: ["s"], doneWhen: "d" })).toBe("Say what starts it.");
  expect(workflowFormError({ name: "n", trigger: "t", steps: ["", " "], doneWhen: "d" })).toBe("Add at least one step.");
  expect(workflowFormError({ name: "n", trigger: "t", steps: ["s"], doneWhen: "" })).toBe("Say when it is done.");
  expect(workflowFormError(ok({ name: "n".repeat(121) }))).toBe("Keep the name under 120 characters.");
  expect(workflowFormError(ok({ steps: ["s".repeat(201)] }))).toBe("Keep each step under 200 characters.");
  expect(workflowFormError(ok({ steps: Array.from({ length: 21 }, (_, i) => `step ${i + 1}`) }))).toBe("Use at most 20 steps.");
  expect(workflowFormError(ok({ trigger: "t".repeat(201) }))).toBe("Keep what starts it under 200 characters.");
  expect(workflowFormError(ok({ doneWhen: "d".repeat(301) }))).toBe("Keep when it is done under 300 characters.");
  expect(workflowFormError(ok())).toBeNull();
});

test("workflowFormError: the limits are inclusive, count characters not UTF-16 units, and the step count is checked before step length", () => {
  expect(workflowFormError(ok({ name: "n".repeat(120), trigger: "t".repeat(200), doneWhen: "d".repeat(300), steps: ["s".repeat(200)] }))).toBeNull();
  expect(workflowFormError(ok({ steps: Array.from({ length: 20 }, (_, i) => `step ${i + 1}`) }))).toBeNull();
  // 120 emoji are 240 UTF-16 units but 120 characters, as efk counts runes.
  expect(workflowFormError(ok({ name: "😀".repeat(120) }))).toBeNull();
  expect(workflowFormError(ok({ name: "😀".repeat(121) }))).toBe("Keep the name under 120 characters.");
  // Blank steps are dropped before counting; surrounding spaces do not count.
  expect(workflowFormError(ok({ steps: [...Array.from({ length: 20 }, (_, i) => `step ${i + 1}`), "", "  "] }))).toBeNull();
  expect(workflowFormError(ok({ name: ` ${"n".repeat(120)} ` }))).toBeNull();
  // 21 steps, one of them over 200: the count rule wins.
  expect(workflowFormError(ok({ steps: [...Array.from({ length: 20 }, () => "s"), "s".repeat(201)] }))).toBe("Use at most 20 steps.");
});

test("workflowBody: the one workflow object efk reads, trimmed, blank steps dropped (AC-15)", () => {
  const body = workflowBody({ name: " Ship a PR ", trigger: "on request", steps: ["write it", " ", "merge it"], doneWhen: "merged" }, []);
  expect(body).toBe('{"id":"ship-a-pr","name":"Ship a PR","trigger":"on request","steps":[{"do":"write it"},{"do":"merge it"}],"done_when":"merged"}');
  // The id is unique among the workflows already recorded.
  expect(JSON.parse(workflowBody({ name: "Ship a PR", trigger: "t", steps: ["s"], doneWhen: "d" }, ["ship-a-pr"])).id).toBe("ship-a-pr-2");
});

test("answerText: list answers with choices go in the order picked, everything else as typed (AC-14)", () => {
  expect(answerText({ kind: "list", choices: ["sdlc", "trading"] } as Question, ["trading", "sdlc"])).toBe("trading, sdlc");
  expect(answerText({ kind: "list", choices: ["sdlc", "trading"] } as Question, ["sdlc"])).toBe("sdlc");
  expect(answerText({ kind: "list", choices: ["sdlc", "trading"] } as Question, [])).toBe("");
  expect(answerText({ kind: "text" } as Question, " x ")).toBe(" x ");
  expect(answerText({ kind: "list" } as Question, "a\nb")).toBe("a\nb");
});

test("isScheduleQuestion: only a workflow's schedule gap question", () => {
  expect(isScheduleQuestion({ id: "wf.ship-pr.schedule" } as Question)).toBe(true);
  expect(isScheduleQuestion({ id: "wf.ship-pr.1.inputs" } as Question)).toBe(false);
  for (const id of ["schedule", "goals", "cadence", "wf.ship-pr.ask.1", "wf.ship-pr.1.schedule", "wf..schedule", "wf.Ship.schedule", "wf.ship-pr.schedule.x", "xwf.ship-pr.schedule"]) {
    expect(isScheduleQuestion({ id } as Question)).toBe(false);
  }
});

test("isMcpCommand: one program name or path, nothing else (AC-17)", () => {
  for (const ok of ["/usr/local/bin/x", "github-mcp", "./bin/server", "a", "x@1.2+3", "a".repeat(4096)]) expect([ok.slice(0, 20), isMcpCommand(ok)]).toEqual([ok.slice(0, 20), true]);
  for (const bad of ["npx -y x", "-rf", "--flag", "", "a\nb", " x", "x ", "x;y", "$(x)", "x|y", "~x", "é", "a".repeat(4097)]) expect([bad.slice(0, 20), isMcpCommand(bad)]).toEqual([bad.slice(0, 20), false]);
});

test("ARGV: exactly the UI argv column of the setup contract (AC-14, AC-15)", () => {
  expect(ARGV.start()).toEqual(["interview", "start"]);
  expect(ARGV.next()).toEqual(["interview", "next"]);
  expect(ARGV.show()).toEqual(["interview", "show"]);
  expect(ARGV.answer("goals")).toEqual(["interview", "answer", "goals", "--stdin"]);
  expect(ARGV.answer("wf.ship-pr.ask.1")).toEqual(["interview", "answer", "wf.ship-pr.ask.1", "--stdin"]);
  expect(ARGV.workflow()).toEqual(["interview", "workflow", "-"]);
  expect(ARGV.clarifyRun("ship-pr")).toEqual(["interview", "clarify", "--workflow", "ship-pr", "--run"]);
  expect(ARGV.clarifyRun(null)).toEqual(["interview", "clarify", "--run"]);
  expect(ARGV.clarifySkip("ship-pr")).toEqual(["interview", "clarify", "-", "--workflow", "ship-pr"]);
  expect(ARGV.clarifySkip(null)).toEqual(["interview", "clarify", "-"]);
  expect(ARGV.done()).toEqual(["interview", "done"]);
  expect(ARGV.preview("30 8 * * 1-5", "America/Los_Angeles")).toEqual(["routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/Los_Angeles"]);
  expect(ARGV.preview("30 8 * * 1-5", "")).toEqual(["routine", "preview", "--schedule", "30 8 * * 1-5"]);
  expect(ARGV.discover()).toEqual(["discover"]);
  expect(ARGV.kitAdd("gh-cli")).toEqual(["kit", "add", "gh-cli"]);
  expect(ARGV.kitAdd("mcp:github", { command: "/bin/gh-mcp" })).toEqual(["kit", "add", "mcp:github", "--command", "/bin/gh-mcp"]);
  expect(ARGV.kitAdd("skill:a/b/c", { acceptWarnings: true })).toEqual(["kit", "add", "skill:a/b/c", "--accept-warnings"]);
  expect(ARGV.kitDecline("gh-cli")).toEqual(["kit", "decline", "gh-cli"]);
  expect(ARGV.init("code")).toEqual(["init", "--mode", "code"]);
  expect(ARGV.init("folder")).toEqual(["init", "--mode", "folder"]);
  expect(ARGV.register()).toEqual(["daemon", "install"]);
});

test("setupError: the bridge error plus the audit warnings a failed kit add printed (AC-17)", () => {
  expect(setupError({ code: "SKILL_AUDIT_WARNINGS", message: "m", remediation: "r", detail: { warnings: ["runs a script", 3] } })).toEqual({
    code: "SKILL_AUDIT_WARNINGS", message: "m", remediation: "r", warnings: ["runs a script"],
  });
  const plain = setupError("boom");
  expect(plain).toEqual({ code: "COMMAND_FAILED", message: "boom", remediation: undefined });
  expect("warnings" in plain).toBe(false);
  // A detail without a warnings array adds nothing.
  expect("warnings" in setupError({ code: "X", message: "m", detail: { other: 1 } })).toBe(false);
  expect("warnings" in setupError({ code: "X", message: "m", detail: { warnings: "runs a script" } })).toBe(false);
  expect("warnings" in setupError(null)).toBe(false);
});

test("the folder picker's permission is in both capability files (AC-11)", () => {
  // `import.meta.dir` is desktop/ui/src; ui-bundle.json governs a hot-loaded UI bundle, main.json the embedded one.
  for (const file of ["main.json", "ui-bundle.json"]) {
    const cap = JSON.parse(readFileSync(join(import.meta.dir, "../../src-tauri/capabilities", file), "utf8")) as { permissions: unknown[] };
    expect(cap.permissions).toContain("dialog:allow-open");
  }
});

// ---- C2: flow helpers over a recording fake bridge ----
// `replies` are queues keyed by the command (`probe`, or the first two argv words); a reply that is an
// Error or carries a `code` is thrown, the way a failed bridge command rejects.
type Rec_ = [string, Record<string, unknown> | undefined];
function fake(replies: Record<string, unknown[]>) {
  const calls: Rec_[] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args]);
    const key = cmd === "setup_probe" ? "probe" : ((args?.argv as string[]) ?? []).slice(0, 2).join(" ");
    const q = replies[key];
    if (!q?.length) throw new Error(`no reply for ${key}`);
    const r = q.shift();
    if (r instanceof Error || (r && typeof r === "object" && "code" in (r as object))) throw r;
    return r;
  };
  return { call, calls };
}
const Q: Question = { id: "goals", pack: "generic", kind: "list", field: "goals", text: "What are the goals?" };
const Q2: Question = { id: "constraints", pack: "generic", kind: "list", field: "constraints", text: "Any constraints?", optional: true };
const probe = (over: Partial<SetupProbe> = {}): SetupProbe => ({ root: "/p", name: "shop", git: true, interview: false, intent: false, config: false, registered_id: null, ...over });
const PROBE: Rec_ = ["setup_probe", { root: "/p" }];
const act = (argv: string[], stdin?: string, root = "/p"): Rec_ => ["setup_action", stdin === undefined ? { root, argv } : { root, argv, stdin }];
const form = (name: string): WorkflowForm => ({ name, trigger: "on request", steps: ["write it"], doneWhen: "merged" });
const NOT_LISTED = { code: "SETUP_NOT_LISTED", message: "EFK added the factory, but it is not in the list yet. Check again in a few seconds." };
const isRun = (args?: Record<string, unknown>) => ((args?.argv as string[] | undefined) ?? []).includes("--run");

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("resume: the five probe shapes route to a view, with the exact calls (AC-13)", async () => {
  // registered wins over everything else the probe reports.
  let f = fake({ probe: [probe({ registered_id: "f1", name: "shop", config: true, intent: true, interview: true })] });
  expect((await resume(f.call, "/p")).view).toEqual({ kind: "registered", id: "f1", name: "shop" });
  expect(f.calls).toEqual([PROBE]);

  // a created factory that was not added to EFK yet: back to the register step.
  f = fake({ probe: [probe({ config: true, intent: true, interview: true })] });
  expect((await resume(f.call, "/p")).view).toEqual({ kind: "register" });
  expect(f.calls).toEqual([PROBE]);

  // the interview is done (intent.yaml exists): efk is asked once whether it still has a question (it has none), then the tools step reads discover.
  const d = { recommendations: [], undecided: [] };
  f = fake({ probe: [probe({ intent: true, interview: true })], "interview next": [{ done: true, step: "done", intent_probed: true }], discover: [d] });
  expect((await resume(f.call, "/p")).view).toEqual({ kind: "tools", discover: d });
  expect(f.calls).toEqual([PROBE, act(["interview", "next"]), act(["discover"])]);

  // an interview in progress: next.
  f = fake({ probe: [probe({ interview: true })], "interview next": [{ done: false, question: Q }] });
  expect((await resume(f.call, "/p")).view).toEqual({ kind: "question", question: Q });
  expect(f.calls).toEqual([PROBE, act(["interview", "next"])]);

  // a fresh folder: start.
  f = fake({ probe: [probe()], "interview start": [{ done: false, question: Q }] });
  const r = await resume(f.call, "/p");
  expect(r.view).toEqual({ kind: "question", question: Q });
  expect(r.probe).toEqual(probe());
  expect(f.calls).toEqual([PROBE, act(["interview", "start"])]);
});

test("answer: the text goes through stdin, never argv (AC-14)", async () => {
  const f = fake({ "interview answer": [{ done: false, question: Q2 }] });
  const v = await answer(f.call, "/p", Q, "a\nb");
  expect(f.calls).toEqual([["setup_action", { root: "/p", argv: ["interview", "answer", "goals", "--stdin"], stdin: "a\nb" }]]);
  expect(v).toEqual({ kind: "question", question: Q2 });
  // text that looks like a flag, and an empty answer (Skip), are sent the same way.
  const g = fake({ "interview answer": [{ done: false, question: Q }, { done: false, question: Q }] });
  await answer(g.call, "/p", Q, "-- leading dashes");
  await answer(g.call, "/p", Q2, "");
  expect(g.calls).toEqual([
    act(["interview", "answer", "goals", "--stdin"], "-- leading dashes"),
    act(["interview", "answer", "constraints", "--stdin"], ""),
  ]);
});

test("route: where the interview goes when no question is left", async () => {
  const shown = { intent: { workflows: [{ id: "ship-pr", name: "Ship a PR" }] } };
  const show = act(["interview", "show"]);
  let f = fake({ "interview show": [shown] });
  expect(await route(f.call, "/p", { done: true, step: "clarify", workflow: "ship-pr" })).toEqual({ kind: "follow-up", workflow: "ship-pr", name: "Ship a PR" });
  expect(f.calls).toEqual([show]);

  // the intent-level pass, before the interview can finish.
  f = fake({ "interview show": [shown] });
  expect(await route(f.call, "/p", { done: true, step: "done", intent_probed: false })).toEqual({ kind: "follow-up", workflow: null, name: "your goals" });
  expect(f.calls).toEqual([show]);

  f = fake({ "interview show": [shown] });
  expect(await route(f.call, "/p", { done: true, step: "done", intent_probed: true })).toEqual({ kind: "finish", names: ["Ship a PR"] });
  expect(f.calls).toEqual([show]);

  // no workflow yet: the form, with nothing taken.
  f = fake({ "interview show": [{}] });
  expect(await route(f.call, "/p", { done: true, step: "workflow" })).toEqual({ kind: "workflow", taken: [] });
  expect(f.calls).toEqual([show]);

  // a question needs no read at all.
  f = fake({});
  expect(await route(f.call, "/p", { done: false, question: Q })).toEqual({ kind: "question", question: Q });
  expect(f.calls).toEqual([]);

  // a workflow the show reply does not list is named by its id.
  f = fake({ "interview show": [{}] });
  expect(await route(f.call, "/p", { done: true, step: "clarify", workflow: "ship-pr" })).toEqual({ kind: "follow-up", workflow: "ship-pr", name: "ship-pr" });
});

test("route: an efk without `step` (older than the app) says so instead of guessing", async () => {
  const f = fake({});
  const err = await route(f.call, "/p", { done: true, next: "efk interview done" } as unknown as InterviewNext).catch((e) => e);
  expect(err.code).toBe("EFK_TOO_OLD");
  expect(err.message).toBe("The efk this app runs is older than the app. Quit and reopen EFK to update it, then try again.");
  expect(f.calls).toEqual([]);
});

test("addWorkflow: the form for another workflow carries the ids already taken", async () => {
  const f = fake({ "interview show": [{ intent: { workflows: [{ id: "ship-a-pr", name: "Ship a PR" }] } }] });
  expect(await addWorkflow(f.call, "/p")).toEqual({ kind: "workflow", taken: ["ship-a-pr"] });
  expect(f.calls).toEqual([act(["interview", "show"])]);
});

test("saveWorkflow: the body goes through stdin with a unique id, then next; no show before the save (AC-15)", async () => {
  const f = fake({ "interview workflow": [{ id: "ship-a-pr-2" }], "interview next": [{ done: false, question: Q }] });
  const v = await saveWorkflow(f.call, "/p", form("Ship a PR"), ["ship-a-pr"]);
  expect(v).toEqual({ kind: "question", question: Q });
  expect(f.calls).toHaveLength(2);
  expect(f.calls[0][0]).toBe("setup_action");
  const first = f.calls[0][1] as { root: string; argv: string[]; stdin: string };
  expect(first.argv).toEqual(["interview", "workflow", "-"]);
  expect(first.stdin).toContain('"id":"ship-a-pr-2"');
  expect(JSON.parse(first.stdin)).toEqual({ id: "ship-a-pr-2", name: "Ship a PR", trigger: "on request", steps: [{ do: "write it" }], done_when: "merged" });
  expect(f.calls[1]).toEqual(act(["interview", "next"]));
});

test("followUp: the same root and workflow run once; a second call joins the first (AC-16)", async () => {
  const gate = deferred();
  const f = fake({ "interview clarify": [{ added: 1, workflow: "ship-pr", harness: "hermes" }], "interview next": [{ done: false, question: Q }] });
  let started = 0;
  const call: Call = async (cmd, args) => {
    if (isRun(args)) { started++; await gate.promise; }
    return f.call(cmd, args);
  };
  const p1 = followUp(call, "/p", "ship-pr");
  const p2 = followUp(call, "/p", "ship-pr");
  expect(inflight.has("/p#ship-pr")).toBe(true);
  await Promise.resolve();
  expect(started).toBe(1);
  gate.resolve();
  const [v1, v2] = await Promise.all([p1, p2]);
  expect(v1).toEqual({ kind: "question", question: Q });
  expect(v2).toBe(v1);
  expect(f.calls.filter((c) => isRun(c[1]))).toHaveLength(1);
  expect(f.calls).toEqual([act(["interview", "clarify", "--workflow", "ship-pr", "--run"]), act(["interview", "next"])]);
  expect(inflight.size).toBe(0);
  // After it settled, a new call starts a new run.
  const g = fake({ "interview clarify": [{ added: 0 }], "interview next": [{ done: false, question: Q }] });
  await followUp(g.call, "/p", "ship-pr");
  expect(g.calls.filter((c) => isRun(c[1]))).toHaveLength(1);
});

test("followUp: another workflow, another root and the intent pass are separate runs", async () => {
  const gate = deferred();
  const runs: string[] = [];
  const call: Call = async (cmd, args) => {
    if (cmd === "setup_action" && isRun(args)) { runs.push(`${args?.root}:${(args?.argv as string[]).join(" ")}`); await gate.promise; return {}; }
    return { done: false, question: Q };
  };
  const ps = [followUp(call, "/p", "a"), followUp(call, "/p", "b"), followUp(call, "/q", "a"), followUp(call, "/p", null), followUp(call, "/p", null)];
  await Promise.resolve();
  expect(runs).toEqual([
    "/p:interview clarify --workflow a --run",
    "/p:interview clarify --workflow b --run",
    "/q:interview clarify --workflow a --run",
    "/p:interview clarify --run",
  ]);
  expect([...inflight.keys()].sort()).toEqual(["/p#_intent", "/p#a", "/p#b", "/q#a"]);
  gate.resolve();
  await Promise.all(ps);
  expect(inflight.size).toBe(0);
});

test("followUp, skipFollowUp: the argv, the empty reply on stdin, and the key (AC-16)", async () => {
  let f = fake({ "interview clarify": [{ added: 1 }], "interview next": [{ done: false, question: Q }] });
  expect(await followUp(f.call, "/p", "ship-pr")).toEqual({ kind: "question", question: Q });
  expect(f.calls).toEqual([act(["interview", "clarify", "--workflow", "ship-pr", "--run"]), act(["interview", "next"])]);

  f = fake({ "interview clarify": [{ added: 1 }], "interview next": [{ done: false, question: Q }] });
  await followUp(f.call, "/p", null);
  expect(f.calls).toEqual([act(["interview", "clarify", "--run"]), act(["interview", "next"])]);

  f = fake({ "interview clarify": [{ added: 0 }], "interview next": [{ done: false, question: Q }] });
  await skipFollowUp(f.call, "/p", "ship-pr");
  expect(f.calls).toEqual([act(["interview", "clarify", "-", "--workflow", "ship-pr"], '{"questions":[]}'), act(["interview", "next"])]);

  f = fake({ "interview clarify": [{ added: 0 }], "interview next": [{ done: false, question: Q }] });
  await skipFollowUp(f.call, "/p", null);
  expect(f.calls).toEqual([act(["interview", "clarify", "-"], '{"questions":[]}'), act(["interview", "next"])]);

  expect(followUpKey("/p", null)).toBe("/p#_intent");
  expect(followUpKey("/p", "ship-pr")).toBe("/p#ship-pr");
});

test("a failed follow-up run frees the slot and rejects with the bridge error, without reading next (AC-16)", async () => {
  const err = { code: "INTERVIEW_CLARIFY_RUN_FAILED", message: "hermes exited 1; log: /p/.factory/interview/clarify/x/run.log" };
  const f = fake({ "interview clarify": [err, { added: 0 }], "interview next": [{ done: false, question: Q }] });
  await expect(followUp(f.call, "/p", "x")).rejects.toEqual(err);
  expect(f.calls).toEqual([act(["interview", "clarify", "--workflow", "x", "--run"])]);
  expect(inflight.size).toBe(0);
  // Try again runs it a second time.
  expect(await followUp(f.call, "/p", "x")).toEqual({ kind: "question", question: Q });
  expect(f.calls.filter((c) => isRun(c[1]))).toHaveLength(2);
});

test("finish: interview done, then discover, then the tools view", async () => {
  const d: Discover = { recommendations: [{ id: "gh-cli", kind: "catalogue", name: "gh", source: "catalogue", why: "w", ask: "Add gh?" }], undecided: ["gh-cli"] };
  const f = fake({ "interview done": [{ done: true }], discover: [d] });
  expect(await finish(f.call, "/p")).toEqual({ kind: "tools", discover: d });
  expect(f.calls).toEqual([act(["interview", "done"]), act(["discover"])]);
});

test("decide: catalogue, skill, MCP, decline and accept-warnings send the contract's argv, then re-read discover (AC-17)", async () => {
  const d = { recommendations: [], undecided: [] };
  const run = async (id: string, dec: Decision) => {
    const f = fake({ "kit add": [{}], "kit decline": [{}], discover: [d] });
    const v = await decide(f.call, "/p", id, dec);
    expect(v).toEqual({ kind: "tools", discover: d });
    return f.calls;
  };
  expect(await run("gh-cli", { add: true })).toEqual([act(["kit", "add", "gh-cli"]), act(["discover"])]);
  expect(await run("mcp:github", { add: true, command: "/bin/gh-mcp" })).toEqual([act(["kit", "add", "mcp:github", "--command", "/bin/gh-mcp"]), act(["discover"])]);
  expect(await run("skill:a/b/c", { add: true, acceptWarnings: true })).toEqual([act(["kit", "add", "skill:a/b/c", "--accept-warnings"]), act(["discover"])]);
  expect(await run("gh-cli", { add: false })).toEqual([act(["kit", "decline", "gh-cli"]), act(["discover"])]);
});

test("decide: a failed kit add rejects with the audit warnings and does not re-read discover (AC-17)", async () => {
  const err = { code: "SKILL_AUDIT_WARNINGS", message: "m", remediation: "r", detail: { warnings: ["runs a script"] } };
  const f = fake({ "kit add": [err] });
  const e = await decide(f.call, "/p", "skill:a/b/c", { add: true }).catch((x) => x);
  expect(setupError(e).warnings).toEqual(["runs a script"]);
  expect(f.calls).toEqual([act(["kit", "add", "skill:a/b/c"])]);
});

test("create: init with the mode, then the register view with what init printed (AC-18)", async () => {
  const created: InitResult = { config: "/p/.factory/efk.yaml", mode: "folder", harnesses: ["hermes"] };
  const f = fake({ "init --mode": [created] });
  expect(await create(f.call, "/p", "folder")).toEqual({ kind: "register", created });
  expect(f.calls).toEqual([act(["init", "--mode", "folder"])]);
});

// AC-13, in the state machine: a PACK_NOT_AVAILABLE from init (an intent an older efk wrote) reaches the wizard as efk gave
// it, and nothing is remembered for the folder: its next load asks efk again, and an interview that is done goes to Tools.
test("create: init's PACK_NOT_AVAILABLE rejects with efk's own error and leaves nothing behind for the folder (AC-13)", async () => {
  const refused = {
    code: "PACK_NOT_AVAILABLE",
    message: "the marketing pack is not built yet (planned for an unscheduled milestone); installed: sdlc",
    remediation: "answer what `efk interview next` asks, then run `efk interview done`, `efk discover` and `efk init`",
  };
  let f = fake({ "init --mode": [refused] });
  const err = await create(f.call, "/c9", "code").catch((e: unknown) => e);
  expect(setupError(err)).toEqual(refused);
  expect(f.calls).toEqual([act(["init", "--mode", "code"], undefined, "/c9")]);

  f = fake({ probe: [probe({ root: "/c9", intent: true, interview: true })], "interview next": [{ done: true, step: "done", intent_probed: true }], discover: [D0] });
  expect((await resume(f.call, "/c9")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c9"), nextAt("/c9"), act(["discover"], undefined, "/c9")]);
});

test("preview: routine preview with the cron and the zone", async () => {
  const p = { text: "At 08:30 on weekdays", next: ["2026-12-01T16:30:00Z"] };
  const f = fake({ "routine preview": [p] });
  expect(await preview(f.call, "/p", "30 8 * * 1-5", "America/Los_Angeles")).toEqual(p);
  expect(f.calls).toEqual([act(["routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/Los_Angeles"])]);
});

test("register: one daemon install, then up to 3 probes 1 s apart (AC-19)", async () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  const install = act(["daemon", "install"]);

  let f = fake({ "daemon install": [{ installed: true }], probe: [probe({ registered_id: "f9" })] });
  expect(await register(f.call, "/p", sleep)).toBe("f9");
  expect(f.calls).toEqual([install, PROBE]);
  expect(sleeps).toEqual([]);

  f = fake({ "daemon install": [{ installed: true }], probe: [probe(), probe(), probe({ registered_id: "f9" })] });
  expect(await register(f.call, "/p", sleep)).toBe("f9");
  expect(f.calls).toEqual([install, PROBE, PROBE, PROBE]);
  expect(sleeps).toEqual([1000, 1000]);
});

test("register: after 3 empty probes it rejects SETUP_NOT_LISTED, with one daemon install only (AC-19)", async () => {
  const f = fake({ "daemon install": [{ installed: true }], probe: [probe(), probe(), probe()] });
  await expect(register(f.call, "/p", async () => undefined)).rejects.toEqual(NOT_LISTED);
  expect(f.calls.filter((c) => c[0] === "setup_action")).toHaveLength(1);
  expect(f.calls.filter((c) => c[0] === "setup_probe")).toHaveLength(3);
});

test("register: a failed daemon install rejects with its error and probes nothing (AC-19)", async () => {
  const err = { code: "COMMAND_FAILED", message: "systemctl failed" };
  const f = fake({ "daemon install": [err] });
  await expect(register(f.call, "/p", async () => undefined)).rejects.toEqual(err);
  expect(f.calls).toEqual([act(["daemon", "install"])]);
});

test("listedId: probes only, never installs; Check again can succeed later (AC-19)", async () => {
  let f = fake({ probe: [probe({ registered_id: "f9" })] });
  expect(await listedId(f.call, "/p", 3, 1000, async () => undefined)).toBe("f9");
  expect(f.calls).toEqual([PROBE]);

  f = fake({ probe: [probe(), probe(), probe()] });
  await expect(listedId(f.call, "/p", 3, 1000, async () => undefined)).rejects.toEqual(NOT_LISTED);
  expect(f.calls.every((c) => c[0] === "setup_probe")).toBe(true);
  expect(f.calls).toHaveLength(3);

  // The default timing is 3 tries 1 s apart: a probe that never lists it stops after the third.
  f = fake({ probe: [probe(), probe(), probe(), probe({ registered_id: "late" })] });
  await expect(listedId(f.call, "/p", undefined, undefined, async () => undefined)).rejects.toEqual(NOT_LISTED);
  expect(f.calls).toHaveLength(3);
});

test("load: the probe's canonical root becomes the root of every later call and the remembered folder", async () => {
  const f = fake({ probe: [probe({ root: "/real/p" })], "interview start": [{ done: false, question: Q }], "interview answer": [{ done: false, question: Q2 }] });
  const l = await load(f.call, "/p/link");
  expect(l.root).toBe("/real/p");
  expect(l.probe.root).toBe("/real/p");
  expect(l.view).toEqual({ kind: "question", question: Q });
  expect(lastRoot).toBe("/real/p");
  // What the wizard does next: every call carries the canonical root.
  await answer(f.call, l.root, Q, "x");
  expect(f.calls.at(-1)).toEqual(act(["interview", "answer", "goals", "--stdin"], "x", "/real/p"));
  // The picked path was only used to find the folder: probe first (Rust canonicalises it), then start.
  expect(f.calls[0]).toEqual(["setup_probe", { root: "/p/link" }]);
  rememberRoot(null);
  expect(lastRoot).toBeNull();
});

test("inflightStore: a new snapshot after a run starts and after it settles, and subscribers hear both", async () => {
  const heard: ReadonlySet<string>[] = [];
  const unsubscribe = inflightStore.subscribe(() => heard.push(inflightStore.get()));
  for (const outcome of ["resolved", "rejected"] as const) {
    const before = inflightStore.get();
    const gate = deferred();
    const call: Call = async (cmd, args) => {
      if (isRun(args)) { await gate.promise; if (outcome === "rejected") throw { code: "INTERVIEW_CLARIFY_RUN_FAILED", message: "x" }; return {}; }
      return { done: false, question: Q };
    };
    const n = heard.length;
    const p = followUp(call, "/p", "ship-pr");
    const during = inflightStore.get();
    expect(during).not.toBe(before);
    expect(during.has("/p#ship-pr")).toBe(true);
    expect(heard).toHaveLength(n + 1);
    gate.resolve();
    await p.catch(() => undefined);
    const after = inflightStore.get();
    expect(after).not.toBe(during);
    expect(after.has("/p#ship-pr")).toBe(false);
    expect(heard).toHaveLength(n + 2);
  }
  unsubscribe();
  // A removed subscriber hears nothing more.
  const n = heard.length;
  await followUp(async () => ({ done: false, question: Q }), "/p", "again");
  expect(heard).toHaveLength(n);
});

// ---- C4: the wizard's pure state ----
const dirty = (): WizardState => ({
  ...initialState("/p"),
  probe: probe({ git: true }),
  pending: "gh-cli",
  error: { code: "COMMAND_FAILED", message: "m" },
  form: { name: "old", trigger: "t", steps: ["a", "b"], doneWhen: "d" },
  formError: "Say what starts it.",
  answer: "typed",
  cron: "1 2 * * *",
  zone: "UTC",
  preview: { text: "t", next: ["n"] },
  previewError: "bad cron",
  mcpOpen: "mcp:github",
  command: "/bin/x",
  warnings: { "skill:a/b/c": ["runs a script"] },
  mode: "code",
  added: true,
});

test("initialState: the remembered folder, the pick view, nothing typed", () => {
  const s = initialState("/p");
  expect(s.root).toBe("/p");
  expect(s.view).toEqual({ kind: "pick" });
  expect(s.busy).toBe(false);
  expect(s.error).toBeNull();
  expect(s.probe).toBeNull();
  expect(s.form).toEqual(emptyWorkflow());
  expect(s.answer).toBe("");
  expect(s.mode).toBeNull();
  expect(s.warnings).toEqual({});
  expect(initialState(null).root).toBeNull();
});

test("enterView: entering a workflow view gives a fresh form (AC-15)", () => {
  const d = dirty();
  const s = enterView(d, { kind: "workflow", taken: ["a"] });
  expect(s.view).toEqual({ kind: "workflow", taken: ["a"] });
  expect(s.form).toEqual(emptyWorkflow());
  expect(s.form).not.toBe(d.form);
  expect(s.formError).toBeNull();
  expect(s.answer).toBe("");
  expect(s.preview).toBeNull();
});

test("enterView: a schedule question starts with an empty cron, the machine's zone and no preview (AC-14)", () => {
  const sched: Question = { id: "wf.ship-pr.schedule", pack: "workflow", kind: "text", field: "workflow", text: "Schedule?", optional: true };
  const s = enterView(dirty(), { kind: "question", question: sched });
  expect(s.cron).toBe("");
  expect(s.zone).toBe(machineZone());
  expect(s.preview).toBeNull();
  expect(s.previewError).toBeNull();
  expect(s.answer).toBe("");
});

test("enterView: the answer starts as [] for a list with choices and as an empty string for every other question (AC-14)", () => {
  const base: Question = { id: "x", pack: "generic", kind: "text", field: "x", text: "?" };
  expect(enterView(dirty(), { kind: "question", question: { ...base, kind: "list", choices: ["a", "b"] } }).answer).toEqual([]);
  expect(enterView(dirty(), { kind: "question", question: { ...base, kind: "text", choices: ["me", "efk"] } }).answer).toBe("");
  expect(enterView(dirty(), { kind: "question", question: { ...base, kind: "list" } }).answer).toBe("");
  expect(enterView(dirty(), { kind: "question", question: base }).answer).toBe("");
  // The cron and zone of an earlier schedule question do not leak into a plain one that follows.
  const s = enterView(dirty(), { kind: "question", question: base });
  expect(s.preview).toBeNull();
  expect(s.previewError).toBeNull();
});

test("enterView: tools keeps the audit warnings and closes the MCP command input (AC-17)", () => {
  const s = enterView(dirty(), { kind: "tools", discover: { recommendations: [], undecided: [] } });
  expect(s.mcpOpen).toBeNull();
  expect(s.command).toBe("");
  expect(s.warnings).toEqual({ "skill:a/b/c": ["runs a script"] });
});

test("enterView: any other view drops the audit warnings", () => {
  for (const view of [{ kind: "pick" }, { kind: "finish", names: [] }, { kind: "create" }, { kind: "register" }] as View[]) {
    expect([view.kind, enterView(dirty(), view).warnings]).toEqual([view.kind, {}]);
  }
});

test("enterView: create offers Folder alone when the folder is not a git repo (AC-18)", () => {
  expect(enterView({ ...dirty(), probe: probe({ git: false }) }, { kind: "create" }).mode).toBe("folder");
});

test("enterView: register starts with nothing added and no error; the folder, probe and busy flag are untouched (AC-19)", () => {
  const d = { ...dirty(), busy: true };
  const s = enterView(d, { kind: "register", created: { config: "c", mode: "folder", harnesses: [] } });
  expect(s.added).toBe(false);
  expect(s.error).toBeNull();
  expect(s.root).toBe(d.root);
  expect(s.probe).toBe(d.probe);
  expect(s.busy).toBe(true);
  expect(s.pending).toBe("gh-cli");
});

test("withoutWarning: a decided recommendation's warnings go, the others stay (AC-17)", () => {
  const s = { ...dirty(), warnings: { "skill:a/b/c": ["x"], "skill:d/e/f": ["y"] } };
  expect(withoutWarning(s, "skill:a/b/c").warnings).toEqual({ "skill:d/e/f": ["y"] });
  expect(withoutWarning(s, "none").warnings).toEqual(s.warnings);
  expect(s.warnings).toEqual({ "skill:a/b/c": ["x"], "skill:d/e/f": ["y"] });
});

test("answerToSend: the schedule answer is `<cron> <zone>`, the others the answer text (AC-14)", () => {
  const sched: Question = { id: "wf.x.schedule", pack: "workflow", kind: "text", field: "workflow", text: "?" };
  const s = (over: Partial<WizardState>) => ({ ...initialState("/p"), ...over });
  expect(answerToSend(s({ cron: "30 8 * * 1-5", zone: "America/Los_Angeles" }), sched)).toBe("30 8 * * 1-5 America/Los_Angeles");
  expect(answerToSend(s({ cron: "  30 8 * * 1-5 ", zone: " UTC " }), sched)).toBe("30 8 * * 1-5 UTC");
  expect(answerToSend(s({ cron: "30 8 * * 1-5", zone: "" }), sched)).toBe("30 8 * * 1-5");
  const list: Question = { id: "packs", pack: "generic", kind: "list", field: "packs", text: "?", choices: ["sdlc", "trading"] };
  expect(answerToSend(s({ answer: ["trading", "sdlc"] }), list)).toBe("trading, sdlc");
  expect(answerToSend(s({ answer: "a\nb" }), { ...list, choices: undefined })).toBe("a\nb");
  expect(answerToSend(s({ answer: "daily", cron: "ignored" }), { ...list, kind: "text", choices: undefined })).toBe("daily");
});

test("cancelWorkflow: Cancel on the form for another workflow reads next and shows the finish view (AC-15)", async () => {
  const f = fake({ "interview next": [{ done: true, step: "done", intent_probed: true }], "interview show": [{ intent: { workflows: [{ id: "a", name: "A" }, { id: "b", name: "B" }] } }] });
  expect(await cancelWorkflow(f.call, "/p")).toEqual({ kind: "finish", names: ["A", "B"] });
  expect(f.calls).toEqual([act(["interview", "next"]), act(["interview", "show"])]);
});

test("openedHash: the factory's Inbox, with the id escaped (AC-19)", () => {
  expect(openedHash("f9")).toBe("#f/f9/inbox");
  expect(openedHash("a b")).toBe("#f/a%20b/inbox");
});

const row = (id: string, decision: "undecided" | "accepted" | "declined" = "undecided"): Rec => ({ id, kind: "catalogue", name: id, source: "catalogue", why: "w", ask: `Add ${id}?`, decision });
const tools = (...recs: Rec[]): View => ({ kind: "tools", discover: { recommendations: recs, undecided: recs.filter((r) => r.decision === "undecided").map((r) => r.id) } });
const ids = (v: View) => (v.kind === "tools" ? v.discover.recommendations.map((r) => r.id) : []);

test("keepRows: a decision keeps the rows where they were, and a recommendation that appears later goes last", () => {
  // efk re-ranks after every decision: the decided kit moves to the end, a new one shows up in the middle.
  const prev = tools(row("a"), row("b"), row("c"), row("d"));
  const next = tools(row("c"), row("n1"), row("a", "accepted"), row("d"), row("n2"), row("b"));
  expect(ids(keepRows(prev, next))).toEqual(["a", "b", "c", "d", "n1", "n2"]);
  // Its decision and the undecided list come from efk, not from the old rows.
  const kept = keepRows(prev, next);
  expect(kept.kind === "tools" && kept.discover.recommendations[0]).toEqual(row("a", "accepted"));
  expect(kept.kind === "tools" && kept.discover.undecided).toEqual(["c", "n1", "d", "n2", "b"]);
  // Applying it again on its own result changes nothing.
  expect(ids(keepRows(kept, next))).toEqual(["a", "b", "c", "d", "n1", "n2"]);
});

test("keepRows: only a tools view replaces a tools view; any other previous or next view passes through untouched", () => {
  const next = tools(row("b"), row("a"));
  expect(keepRows(null, next)).toBe(next);
  expect(keepRows({ kind: "finish", names: ["x"] }, next)).toBe(next);
  const create: View = { kind: "create" };
  expect(keepRows(tools(row("a")), create)).toBe(create);
});

test("workflowBody: every field is trimmed, done_when included, and a blank step is dropped (AC-15)", () => {
  const body = JSON.parse(workflowBody({ name: " N ", trigger: " T ", steps: [" a ", " ", "b"], doneWhen: " D " }, []));
  expect(body).toEqual({ id: "n", name: "N", trigger: "T", steps: [{ do: "a" }, { do: "b" }], done_when: "D" });
});

// ---- resuming a folder whose interview already wrote intent.yaml ----
const SDLC_REPO: Question = { id: "sdlc.repo", pack: "sdlc", kind: "text", field: "pack.repo", optional: true, text: "If this factory works in a git repo: which GitHub repo (owner/name)? Leave empty to use this checkout's origin." };
const nextAt = (root: string) => act(["interview", "next"], undefined, root);

const probeAt = (root: string): Rec_ => ["setup_probe", { root }];
const D0: Discover = { recommendations: [], undecided: [] };

// AC-15: an interview an older efk started was never asked sdlc.repo and sdlc.merge. Its intent.yaml exists, and this efk
// still has them open: the folder resumes at that question instead of at Tools.
test("resume: intent.yaml exists but efk still asks a question (an interview an older efk started, an answer changed after done): resume there, not at Tools (AC-15)", async () => {
  const f = fake({ probe: [probe({ root: "/c2", intent: true, interview: true })], "interview next": [{ done: false, question: SDLC_REPO }] });
  const r = await resume(f.call, "/c2");
  expect(r.view).toEqual({ kind: "question", question: SDLC_REPO });
  expect(f.calls).toEqual([probeAt("/c2"), nextAt("/c2")]); // no discover: the tools step is not read behind a pending question
});

test("resume: no interview state means nothing to ask, so Tools as before; a failed read of next keeps that route (C-1)", async () => {
  let f = fake({ probe: [probe({ root: "/c3", intent: true, interview: false })], discover: [D0] });
  expect((await resume(f.call, "/c3")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c3"), act(["discover"], undefined, "/c3")]);

  f = fake({ probe: [probe({ root: "/c3", intent: true, interview: true })], "interview next": [{ code: "INTERVIEW_NOT_STARTED", message: "state.json is damaged" }], discover: [D0] });
  expect((await resume(f.call, "/c3")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c3"), nextAt("/c3"), act(["discover"], undefined, "/c3")]);
});

// AC-18: a folder whose interview wrote intent.yaml resumes through route(), like every other path: a workflow follow-up
// or the goals pass that efk still has pending is not skipped, and only a finished, probed interview goes to Tools.
test("resume: intent.yaml exists and efk has a follow-up pending (a workflow's, or the goals pass): resume there, not at Tools (AC-18)", async () => {
  const shown = { intent: { workflows: [{ id: "ship-pr", name: "Ship a PR" }] } };
  const show = act(["interview", "show"], undefined, "/c4");
  const at = (next: InterviewNext) => fake({ probe: [probe({ root: "/c4", intent: true, interview: true })], "interview next": [next], "interview show": [shown] });

  let f = at({ done: true, step: "clarify", workflow: "ship-pr" });
  expect((await resume(f.call, "/c4")).view).toEqual({ kind: "follow-up", workflow: "ship-pr", name: "Ship a PR" });
  expect(f.calls).toEqual([probeAt("/c4"), nextAt("/c4"), show]); // no discover

  f = at({ done: true, step: "done", intent_probed: false });
  expect((await resume(f.call, "/c4")).view).toEqual({ kind: "follow-up", workflow: null, name: "your goals" });
  expect(f.calls).toEqual([probeAt("/c4"), nextAt("/c4"), show]);

  // No workflow saved yet: the form, with nothing taken.
  f = fake({ probe: [probe({ root: "/c4", intent: true, interview: true })], "interview next": [{ done: true, step: "workflow" }], "interview show": [{}] });
  expect((await resume(f.call, "/c4")).view).toEqual({ kind: "workflow", taken: [] });
  expect(f.calls).toEqual([probeAt("/c4"), nextAt("/c4"), show]);

  // An interview that is done and probed is the only one that goes on to Tools.
  f = fake({ probe: [probe({ root: "/c4", intent: true, interview: true })], "interview next": [{ done: true, step: "done", intent_probed: true }], discover: [D0] });
  expect((await resume(f.call, "/c4")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c4"), nextAt("/c4"), act(["discover"], undefined, "/c4")]);

  // An efk older than the app has no `step`: route says so, as it does on every other path.
  f = fake({ probe: [probe({ root: "/c4", intent: true, interview: true })], "interview next": [{ done: true }] });
  await expect(resume(f.call, "/c4")).rejects.toMatchObject({ code: "EFK_TOO_OLD" });
});

// ---- Use this pack: start a folder's interview from a shared pack ----
test("ARGV.packInstall is the allowlisted pack install argv (AC-15)", () => {
  expect(ARGV.packInstall("weekly-newsletter")).toEqual(["pack", "install", "weekly-newsletter"]);
});

test("startFromPack: a fresh folder probes, installs, asks for the next question, probes again (AC-15)", async () => {
  const f = fake({
    probe: [probe(), probe({ interview: true })],
    "pack install": [{ id: "weekly-newsletter" }],
    "interview next": [{ done: false, question: Q }],
  });
  const r = await startFromPack(f.call, "/p", "weekly-newsletter");
  expect(f.calls).toEqual([PROBE, act(["pack", "install", "weekly-newsletter"]), act(["interview", "next"]), PROBE]);
  expect(r.view).toEqual({ kind: "question", question: Q });
  expect(r.probe.interview).toBe(true);
});

test("startFromPack: a folder that already has anything is MARKET_FOLDER_IN_USE and nothing else runs (AC-15)", async () => {
  for (const over of [{ interview: true }, { intent: true }, { config: true }, { registered_id: "f1" }] as Partial<SetupProbe>[]) {
    const f = fake({ probe: [probe(over)] });
    const e = await startFromPack(f.call, "/p", "weekly-newsletter").catch((x: unknown) => x as { code: string; message: string; remediation: string });
    expect((e as { code: string }).code).toBe("MARKET_FOLDER_IN_USE");
    expect((e as { message: string }).message).toBe("This folder already has an interview or a factory.");
    expect((e as { remediation: string }).remediation).toBe("Install a pack into a folder with no interview, intent or factory yet: pick another folder.");
    expect(f.calls).toEqual([PROBE]);
  }
});

test("startFromPack: efk's own refusal of the install is passed on, with no next or second probe", async () => {
  const refused = { code: "MARKET_FOLDER_IN_USE", message: "x exists" };
  const f = fake({ probe: [probe()], "pack install": [refused] });
  expect(await startFromPack(f.call, "/p", "weekly-newsletter").catch((x: unknown) => x)).toBe(refused);
  expect(f.calls).toEqual([PROBE, act(["pack", "install", "weekly-newsletter"])]);
});

test("stageOf: every view lands in its stage (AC-2)", () => {
  const q = (id: string, field = "goals", pack = "generic") => ({ id, field, pack, kind: "text" as const, text: "?" });
  const cases: [View, Stage][] = [
    [{ kind: "pick" }, "Folder"],
    [{ kind: "registered", id: "f", name: "n" }, "Folder"],
    [{ kind: "question", question: q("goals") }, "About"],
    [{ kind: "question", question: q("amb.metrics", "success_metrics") }, "About"],
    [{ kind: "question", question: q("wf.w.1.inputs", "workflow", "workflow") }, "Workflows"],
    [{ kind: "question", question: q("wf.w.ask.1", "workflow:w") }, "Workflows"],
    [{ kind: "question", question: q("llm.1", "clarifications") }, "Workflows"],
    [{ kind: "workflow", taken: [] }, "Workflows"],
    [{ kind: "follow-up", workflow: null, name: "your goals" }, "Workflows"],
    [{ kind: "finish", names: [] }, "Workflows"],
    [{ kind: "tools", discover: { recommendations: [], undecided: [] } }, "Tools"],
    [{ kind: "create" }, "Create"],
    [{ kind: "register" }, "Create"],
  ];
  for (const [v, want] of cases) expect([v.kind, stageOf(v)]).toEqual([v.kind, want]);
  expect(STAGES).toEqual(["Folder", "About", "Workflows", "Tools", "Create"]);
});

test("createAndRegister: init, then daemon install; a failed install leaves Register and never re-runs init (AC-4)", async () => {
  const calls: string[][] = [];
  let installs = 0;
  const call = (async (cmd: string, args: { argv?: string[] }) => {
    if (cmd === "setup_action") {
      calls.push(args.argv!);
      if (args.argv![0] === "init") return { config: ".factory/efk.yaml", mode: "folder", harnesses: ["claude-code"] };
      if (args.argv![0] === "daemon" && ++installs === 1) throw { code: "COMMAND_FAILED", message: "boom" };
      return {};
    }
    if (cmd === "setup_probe") return { root: "/r", name: "r", git: false, interview: true, intent: true, config: true, registered_id: installs > 1 ? "efk-1" : null };
    throw new Error(cmd);
  }) as unknown as Call;
  const seen: View[] = [];
  await expect(createAndRegister(call, "/r", "folder", false, (v) => seen.push(v), async () => undefined)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
  expect(seen.map((v) => v.kind)).toEqual(["register"]);
  expect(await register(call, "/r", async () => undefined)).toBe("efk-1");
  expect(calls).toEqual([["init", "--mode", "folder"], ["daemon", "install"], ["daemon", "install"]]);
});

// A fake bridge for the Create flow: records every setup_action argv, answers init, and takes the rest from `over`.
function createFake(over: { done?: unknown; install?: unknown; listed?: string | null } = {}) {
  const calls: string[][] = [];
  const call = (async (cmd: string, args: { argv?: string[] }) => {
    if (cmd === "setup_action") {
      const argv = args.argv!;
      calls.push(argv);
      if (argv[0] === "init") return { config: ".factory/efk.yaml", mode: "folder", harnesses: ["claude-code"] };
      if (argv[0] === "interview" && over.done) throw over.done;
      if (argv[0] === "daemon" && over.install) throw over.install;
      return {};
    }
    if (cmd === "setup_probe") return { root: "/r", name: "r", git: false, interview: true, intent: true, config: true, registered_id: over.listed === undefined ? "efk-1" : over.listed };
    throw new Error(cmd);
  }) as unknown as Call;
  return { call, calls };
}

test("createAndRegister: a folder with an interview runs `interview done` right before init, so intent.yaml is never stale (AC-18, D5a)", async () => {
  const f = createFake();
  const seen: View[] = [];
  expect(await createAndRegister(f.call, "/r", "folder", true, (v) => seen.push(v), async () => undefined)).toBe("efk-1");
  expect(f.calls).toEqual([["interview", "done"], ["init", "--mode", "folder"], ["daemon", "install"]]);
  // Register shows what init printed.
  expect(seen).toEqual([{ kind: "register", created: { config: ".factory/efk.yaml", mode: "folder", harnesses: ["claude-code"] } }]);
  // A folder with no interview state (set up by hand) has no done to run.
  const g = createFake();
  await createAndRegister(g.call, "/r", "code", false, () => undefined, async () => undefined);
  expect(g.calls).toEqual([["init", "--mode", "code"], ["daemon", "install"]]);
});

test("createAndRegister: a failed `interview done` or init stops there: no Register view, no install (D5, D5a)", async () => {
  const refused = { code: "INTERVIEW_INCOMPLETE", message: "unanswered: sdlc.repo" };
  let seen: View[] = [];
  let f = createFake({ done: refused });
  await expect(createAndRegister(f.call, "/r", "folder", true, (v) => seen.push(v), async () => undefined)).rejects.toEqual(refused);
  expect(f.calls).toEqual([["interview", "done"]]);
  expect(seen).toEqual([]);

  seen = [];
  const bad = { code: "FACTORY_EXISTS", message: "efk.yaml exists" };
  const calls: string[][] = [];
  const call = (async (cmd: string, args: { argv?: string[] }) => { calls.push(args.argv!); if (args.argv![0] === "init") throw bad; return {}; }) as unknown as Call;
  await expect(createAndRegister(call, "/r", "folder", false, (v) => seen.push(v), async () => undefined)).rejects.toEqual(bad);
  expect(calls).toEqual([["init", "--mode", "folder"]]);
  expect(seen).toEqual([]);
});

test("createAndRegister: an install that failed after the folder got registered opens it, with no second install (D5b)", async () => {
  const f = createFake({ install: { code: "COMMAND_FAILED", message: "lost the reply" }, listed: "efk-9" });
  const seen: View[] = [];
  expect(await createAndRegister(f.call, "/r", "code", false, (v) => seen.push(v), async () => undefined)).toBe("efk-9");
  expect(f.calls).toEqual([["init", "--mode", "code"], ["daemon", "install"]]);
  expect(seen.map((v) => v.kind)).toEqual(["register"]);
  // Not listed either: the install's own error is what the user sees.
  const g = createFake({ install: { code: "COMMAND_FAILED", message: "boom" }, listed: null });
  await expect(createAndRegister(g.call, "/r", "code", false, () => undefined, async () => undefined)).rejects.toMatchObject({ code: "COMMAND_FAILED", message: "boom" });
  expect(g.calls.filter((a) => a[0] === "daemon")).toHaveLength(1);
});

test("reviewOf: goals, never, workflow chains and tool counts for the Create stage (AC-5)", () => {
  const show = { intent: { goals: ["Write a digest"], never_without_me: ["Email people"], workflows: [{ id: "w", name: "Weekly digest", steps: [{ do: "Collect" }, { do: "Write", human_decides: true }] }] } };
  const recs = [{ decision: "accepted" }, { decision: "accepted" }, { decision: "declined" }, { decision: "declined" }, { decision: "declined" }] as Rec[];
  expect(reviewOf(show, recs)).toEqual({ goals: ["Write a digest"], never: ["Email people"], metrics: [], constraints: [], cadence: "", harness: "", repo: "", merge: "",
    workflows: [{ name: "Weekly digest", chain: ["Collect", "You: Write"] }], added: 2, declined: 3 });
  // A second case: every About value, from the stored answers and the intent (the first harness is the one shown).
  const full = { answers: { "sdlc.merge": "REVIEWED", "sdlc.repo": "o/r" }, intent: { goals: ["g1", "g2"], never_without_me: [], success_metrics: ["Time saved per week"], constraints: ["No weekends"], cadence: "weekly", harnesses: ["codex", "claude-code"], workflows: [] } };
  expect(reviewOf(full, [])).toEqual({ goals: ["g1", "g2"], never: [], metrics: ["Time saved per week"], constraints: ["No weekends"], cadence: "weekly", harness: "codex", repo: "o/r", merge: "REVIEWED", workflows: [], added: 0, declined: 0 });
});

test("reviewOf: an empty reply reads as empty values, and a recommendation with no decision counts as neither (AC-5)", () => {
  expect(reviewOf({}, [])).toEqual({ goals: [], never: [], metrics: [], constraints: [], cadence: "", harness: "", repo: "", merge: "", workflows: [], added: 0, declined: 0 });
  const recs = [{ decision: "undecided" }, { decision: "accepted" }, {}] as Rec[];
  expect(reviewOf({}, recs)).toMatchObject({ added: 1, declined: 0 });
  // A workflow with no steps has an empty chain; a human step reads "You: <step>" and an EFK step as written.
  expect(reviewOf({ intent: { workflows: [{ id: "a", name: "A" }, { id: "b", name: "B", steps: [{ do: "x", human_decides: false }, { do: "y", human_decides: true }] }] } }, []).workflows)
    .toEqual([{ name: "A", chain: [] }, { name: "B", chain: ["x", "You: y"] }]);
});

test("reviewView: one interview show, then the create view with the review (AC-5)", async () => {
  const shown = { answers: { "sdlc.merge": "AUTO" }, intent: { goals: ["g"], never_without_me: ["n"], cadence: "daily", workflows: [{ id: "w", name: "W", steps: [{ do: "s" }] }] } };
  const f = fake({ "interview show": [shown] });
  const recs = [{ decision: "accepted" }, { decision: "declined" }] as Rec[];
  const v = await reviewView(f.call, "/p", recs);
  expect(v).toEqual({ kind: "create", review: reviewOf(shown, recs) });
  expect((v as { review: Review }).review).toMatchObject({ goals: ["g"], never: ["n"], cadence: "daily", merge: "AUTO", workflows: [{ name: "W", chain: ["s"] }], added: 1, declined: 1 });
  expect(f.calls).toEqual([act(["interview", "show"])]);
  // A failed read is efk's own error, not an empty review.
  const g = fake({ "interview show": [{ code: "INTERVIEW_NOT_STARTED", message: "no interview here" }] });
  await expect(reviewView(g.call, "/p", [])).rejects.toMatchObject({ code: "INTERVIEW_NOT_STARTED" });
});

test("enterView: create preselects the kind, Code for a git folder and Folder otherwise; a chosen kind stays for a git folder (D19)", () => {
  const into = (over: Partial<WizardState>) => enterView({ ...dirty(), ...over }, { kind: "create" }).mode;
  expect(into({ probe: probe({ git: true }), mode: null })).toBe("code");
  expect(into({ probe: probe({ git: false }), mode: null })).toBe("folder");
  expect(into({ probe: null, mode: null })).toBe("folder");
  // The user's pick survives a trip back (Edit) and forward again, for a git folder.
  expect(into({ probe: probe({ git: true }), mode: "folder" })).toBe("folder");
  expect(into({ probe: probe({ git: true }), mode: "code" })).toBe("code");
  // A folder that is not a git repo has Folder only: a kind left over from another folder never survives.
  expect(into({ probe: probe({ git: false }), mode: "code" })).toBe("folder");
});

// ---- D4b, D24: no silent loss ----
test("closeAction: busy ignores, then dirty asks, else closes (AC-16b)", () => {
  expect(closeAction({ busy: true, dirty: false })).toBe("ignore");
  expect(closeAction({ busy: true, dirty: true })).toBe("ignore"); // busy wins: force never skips it
  expect(closeAction({ busy: false, dirty: true })).toBe("confirm");
  expect(closeAction({ busy: false, dirty: false })).toBe("close");
});

test("isDirty: a typed draft, text typed into the old question card and an edited old workflow form are unsent work (AC-16b, D24)", () => {
  const clean = initialState("/p");
  const sample: Question = { id: "goals", pack: "generic", kind: "text", field: "goals", text: "?" };
  const asking = (over: Partial<WizardState>): WizardState => ({ ...clean, view: { kind: "question", question: sample }, ...over });
  expect(isDirty(clean)).toBe(false);
  // Chip drafts live in state, keyed by field id; blanks do not count.
  expect(isDirty({ ...clean, drafts: { "about-goals": "Ship" } })).toBe(true);
  expect(isDirty({ ...clean, drafts: { "about-goals": "  ", "step-2-inputs": "" } })).toBe(false);
  expect(isDirty({ ...clean, drafts: { "about-goals": "", "about-never": " x " } })).toBe(true);
  // The old question card: typed text, or a picked choice, on a question view only.
  expect(isDirty(asking({ answer: "typed" }))).toBe(true);
  expect(isDirty(asking({ answer: "   " }))).toBe(false);
  expect(isDirty(asking({ answer: ["sdlc"] }))).toBe(true);
  expect(isDirty(asking({ answer: [] }))).toBe(false);
  expect(isDirty({ ...clean, answer: "left over from another view" })).toBe(false);
  // The old workflow form: edited, or still the empty one the view started with, on a workflow view only.
  const wf = (form: WorkflowForm): WizardState => ({ ...clean, view: { kind: "workflow", taken: [] }, form });
  expect(isDirty(wf(emptyWorkflow()))).toBe(false);
  expect(isDirty(wf({ ...emptyWorkflow(), name: "Ship" }))).toBe(true);
  expect(isDirty(wf({ ...emptyWorkflow(), steps: ["", "b"] }))).toBe(true);
  expect(isDirty({ ...clean, form: { ...emptyWorkflow(), name: "left over" } })).toBe(false);
});

test("isDirty: a typed cron, a changed zone and a typed MCP command are unsent work too (AC-16b, D24)", () => {
  const clean = initialState("/p");
  const sched: Question = { id: "wf.w.schedule", pack: "generic", kind: "text", field: "workflow:w:schedule", text: "When?" };
  const plain: Question = { id: "goals", pack: "generic", kind: "text", field: "goals", text: "?" };
  const asking = (q: Question, over: Partial<WizardState>): WizardState => ({ ...clean, view: { kind: "question", question: q }, ...over });
  const zone = machineZone() || ""; // what enterView puts in the field: a default, not an edit
  // The schedule question keeps its text in cron and zone, not in answer.
  expect(isDirty(asking(sched, { cron: "0 9 * * 1", zone }))).toBe(true);
  expect(isDirty(asking(sched, { cron: "   ", zone }))).toBe(false);
  expect(isDirty(asking(sched, { cron: "", zone }))).toBe(false);
  expect(isDirty(asking(sched, { cron: "", zone: zone + "/typed" }))).toBe(true);
  expect(isDirty(asking(sched, { cron: "", zone: "" }))).toBe(zone !== "");
  // cron and zone count on a schedule question only: another question, or another view, leaves them behind.
  expect(isDirty(asking(plain, { cron: "0 9 * * 1" }))).toBe(false);
  expect(isDirty({ ...clean, cron: "0 9 * * 1" })).toBe(false);
  // The MCP command box on Tools: text typed while a row's command input is open.
  const tools = (over: Partial<WizardState>): WizardState => ({ ...clean, view: { kind: "tools", discover: D0 }, ...over });
  expect(isDirty(tools({ mcpOpen: "mcp:github", command: "/usr/local/bin/github-mcp" }))).toBe(true);
  expect(isDirty(tools({ mcpOpen: "mcp:github", command: "  " }))).toBe(false);
  expect(isDirty(tools({ mcpOpen: null, command: "left over" }))).toBe(false);
  expect(isDirty({ ...clean, mcpOpen: "mcp:github", command: "/x" })).toBe(false); // not on the Tools view
});

test("initialState and enterView: the close bar and the chip drafts start empty and every new view resets them (AC-16b, D4b, D24)", () => {
  const s = initialState("/p");
  expect(s.confirmClose).toBe(false);
  expect(s.drafts).toEqual({});
  const d: WizardState = { ...dirty(), confirmClose: "folder", drafts: { "about-goals": "half a goal" } };
  for (const view of [{ kind: "pick" }, { kind: "question", question: Q }, { kind: "workflow", taken: [] }, { kind: "tools", discover: D0 }, { kind: "create" }, { kind: "register" }] as View[]) {
    const e = enterView(d, view);
    expect([view.kind, e.confirmClose, e.drafts]).toEqual([view.kind, false, {}]);
  }
  expect(d.drafts).toEqual({ "about-goals": "half a goal" }); // the input state is not touched
});
