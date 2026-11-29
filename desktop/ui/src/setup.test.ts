import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Call } from "./actions";
import {
  ARGV, addWorkflow, answer, answerText, answerToSend, cancelWorkflow, changePack, create, decide, emptyWorkflow, enterView, finish, followUp, followUpKey, inflight, inflightStore, initialState, installedIn, isMcpCommand, isPackRefusal, isScheduleQuestion,
  keepRows, lastRoot, listedId, load, machineZone, openedHash, preview, register, rememberRoot, resume, route, saveWorkflow, setupError, skipFollowUp, startFromPack, withoutWarning, workflowBody, workflowFormError, workflowId,
  type Decision, type Discover, type InitResult, type InterviewNext, type Question, type Rec, type SetupProbe, type View, type WizardState, type WorkflowForm,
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

test("enterView: create offers Folder alone when the folder is not a git repo, and no pick otherwise (AC-18)", () => {
  expect(enterView({ ...dirty(), probe: probe({ git: false }) }, { kind: "create" }).mode).toBe("folder");
  expect(enterView({ ...dirty(), probe: probe({ git: true }) }, { kind: "create" }).mode).toBeNull();
  expect(enterView({ ...dirty(), probe: null }, { kind: "create" }).mode).toBeNull();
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

// ---- a pack efk will not build: PACK_NOT_AVAILABLE (PR #548 QA round 1, C-1) ----
// Every test uses its own folder: the app remembers a refusal per folder, and the tests share one module.
const REFUSED = {
  code: "PACK_NOT_AVAILABLE",
  message: "the marketing pack is not built yet (planned for M10); installed: sdlc",
  remediation: "That pack is not built yet; the message names the milestone. Interview again with an installed pack (efk effects lists them).",
};
const PACKS: Question = {
  id: "packs", pack: "generic", kind: "list", field: "packs", choices: ["sdlc", "trading", "marketing"],
  text: "What kind of work should this factory do? sdlc = write and ship code in a git repo; trading = research and paper-trade strategies; marketing = write and schedule content. Name one or more.",
};
const SDLC_REPO: Question = { id: "sdlc.repo", pack: "sdlc", kind: "text", field: "pack.repo", optional: true, text: "Which GitHub repo (owner/name)? Leave empty to use this checkout's origin." };
const FINISHED = { done: true, step: "done", intent_probed: true } as const;
const nextAt = (root: string) => act(["interview", "next"], undefined, root);

test("isPackRefusal: only efk's PACK_NOT_AVAILABLE", () => {
  expect(isPackRefusal(REFUSED)).toBe(true);
  for (const e of [{ code: "INTERVIEW_ANSWER_INVALID", message: "m" }, { code: "pack_not_available", message: "m" }, { code: "", message: "m" }, null, undefined]) {
    expect(isPackRefusal(e)).toBe(false);
  }
});

test("installedIn: the packs efk names after `installed:`, from both of its messages", () => {
  const cases: [string, string[]][] = [
    ["the marketing pack is not built yet (planned for M10); installed: sdlc", ["sdlc"]],
    ["packs: marketing is not installed (planned for M10); installed: sdlc", ["sdlc"]],
    ["the trading pack is not built yet (planned for M8); installed: sdlc, trading", ["sdlc", "trading"]],
    ["installed: sdlc,  trading ,", ["sdlc", "trading"]],
    ["packs: sdlc is not installed; installed: none", []],
    ["packs: sdlc is not installed; installed: ", []],
    ["packs: sdlc is not installed; installed: (none)", []],
    ["the marketing pack is not installed", []],
    ["", []],
  ];
  for (const [message, want] of cases) expect([message, installedIn(message)]).toEqual([message, want]);
});

test("changePack: efk has nothing open, so the packs question is built from its refusal (choices = the installed packs, why = its words) (C-1)", async () => {
  const f = fake({ "interview next": [FINISHED] });
  const v = await changePack(f.call, "/c1", REFUSED);
  expect(v).toEqual({
    kind: "question",
    question: { id: "packs", pack: "generic", kind: "list", field: "packs", text: "Which pack should this factory use?", why: REFUSED.message, choices: ["sdlc"] },
  });
  // One read of `next`, nothing written: the answer goes through the normal `interview answer` path.
  expect(f.calls).toEqual([nextAt("/c1")]);
});

test("changePack: an efk that asks `packs` again supplies the question and its choices; the refusal's message rides along as the why (C-1)", async () => {
  const asked: Question = { ...PACKS, choices: ["sdlc"] };
  const f = fake({ "interview next": [{ done: false, question: asked }] });
  expect(await changePack(f.call, "/c1b", REFUSED)).toEqual({ kind: "question", question: { ...asked, why: REFUSED.message } });
  expect(f.calls).toEqual([nextAt("/c1b")]);
  // A why of efk's own stays.
  const own = fake({ "interview next": [{ done: false, question: { ...asked, why: "efk says" } }] });
  expect(await changePack(own.call, "/c1b", REFUSED)).toEqual({ kind: "question", question: { ...asked, why: "efk says" } });
});

test("changePack: any other open question is asked as efk gives it, without the refusal (the interview is not finished) (C-1)", async () => {
  const f = fake({ "interview next": [{ done: false, question: SDLC_REPO }] });
  expect(await changePack(f.call, "/c1c", REFUSED)).toEqual({ kind: "question", question: SDLC_REPO });
});

test("changePack: no installed list in the refusal means no choices, and no refusal at all means no why (C-1)", async () => {
  let f = fake({ "interview next": [FINISHED] });
  const v = await changePack(f.call, "/c1d", { code: "PACK_NOT_AVAILABLE", message: "that pack is not available" });
  expect(v.kind === "question" && v.question).toEqual({ id: "packs", pack: "generic", kind: "list", field: "packs", text: "Which pack should this factory use?", why: "that pack is not available" });
  f = fake({ "interview next": [FINISHED] });
  const bare = await changePack(f.call, "/c1d", null);
  expect(bare.kind === "question" && bare.question).toEqual({ id: "packs", pack: "generic", kind: "list", field: "packs", text: "Which pack should this factory use?" });
});

test("changePack: a failed next rejects with the bridge error and shows nothing else (C-1)", async () => {
  const err = { code: "INTERVIEW_NOT_STARTED", message: "no state.json" };
  const f = fake({ "interview next": [err] });
  await expect(changePack(f.call, "/c1e", REFUSED)).rejects.toEqual(err);
  expect(f.calls).toEqual([nextAt("/c1e")]);
});

test("recovery: Create refused, Change pack, the packs answer, the new pack's questions, finish, tools, Create: the views and every argv in order (C-1)", async () => {
  const root = "/c8";
  const created: InitResult = { config: "/c8/.factory/efk.yaml", mode: "folder", harnesses: ["hermes"] };
  const rec: Rec = { id: "gh-cli", kind: "catalogue", name: "gh", source: "catalogue", why: "w", ask: "Add gh?", decision: "accepted" };
  const d: Discover = { recommendations: [rec], undecided: [] };
  const f = fake({
    "init --mode": [REFUSED, created],
    "interview next": [FINISHED], // Change pack: nothing open, so efk gives no packs question
    "interview answer": [{ done: false, question: SDLC_REPO }, FINISHED], // packs, then the new pack's one open question
    "interview show": [{ intent: { workflows: [{ id: "ship-pr", name: "Ship a PR" }] } }],
    "interview done": [{ done: true }],
    discover: [d],
  });

  // 1. Create, refused. The wizard keeps the error on the Create step.
  const err = await create(f.call, root, "folder").catch((e) => e);
  expect(err).toEqual(REFUSED);
  expect(isPackRefusal(setupError(err))).toBe(true);

  // 2. Change pack: back to the packs question, with only the installed pack to pick.
  const v2 = await changePack(f.call, root, setupError(err));
  expect(v2.kind).toBe("question");
  const packs = (v2 as { question: Question }).question;
  expect([packs.id, packs.choices]).toEqual(["packs", ["sdlc"]]);

  // 3. The answer goes through `interview answer packs --stdin`; the new pack's open question comes next.
  const v3 = await answer(f.call, root, packs, answerToSend({ answer: ["sdlc"], cron: "", zone: "" }, packs));
  expect(v3).toEqual({ kind: "question", question: SDLC_REPO });
  // 4. Skipping it finishes the interview: the finish view (the other answers were never asked again).
  expect(await answer(f.call, root, SDLC_REPO, "")).toEqual({ kind: "finish", names: ["Ship a PR"] });
  // 5. Finish interview re-runs `interview done`, then `discover`.
  expect(await finish(f.call, root)).toEqual({ kind: "tools", discover: d });
  // 6. Back at Create, it works.
  expect(await create(f.call, root, "folder")).toEqual({ kind: "register", created });

  expect(f.calls).toEqual([
    act(["init", "--mode", "folder"], undefined, root),
    nextAt(root),
    act(["interview", "answer", "packs", "--stdin"], "sdlc", root),
    act(["interview", "answer", "sdlc.repo", "--stdin"], "", root),
    act(["interview", "show"], undefined, root),
    act(["interview", "done"], undefined, root),
    act(["discover"], undefined, root),
    act(["init", "--mode", "folder"], undefined, root),
  ]);
  // Only the one answer changed: no other interview question was answered again.
  expect(f.calls.filter(([, a]) => ((a?.argv as string[]) ?? []).slice(0, 2).join(" ") === "interview answer").map(([, a]) => (a?.argv as string[])[2])).toEqual(["packs", "sdlc.repo"]);
});

const probeAt = (root: string): Rec_ => ["setup_probe", { root }];
const D0: Discover = { recommendations: [], undecided: [] };

test("resume: intent.yaml exists but efk still asks a question (a pack it asks again, an answer changed after done): resume there, not at Tools (C-1)", async () => {
  const asked: Question = { ...PACKS, choices: ["sdlc"] };
  let f = fake({ probe: [probe({ root: "/c2", intent: true, interview: true })], "interview next": [{ done: false, question: asked }] });
  const r = await resume(f.call, "/c2");
  expect(r.view).toEqual({ kind: "question", question: asked });
  expect(f.calls).toEqual([probeAt("/c2"), nextAt("/c2")]); // no discover: the tools step is not read behind a pending question
  // Any other open question counts too: an interrupted change of pack leaves the new pack's questions open.
  f = fake({ probe: [probe({ root: "/c2", intent: true, interview: true })], "interview next": [{ done: false, question: SDLC_REPO }] });
  expect((await resume(f.call, "/c2")).view).toEqual({ kind: "question", question: SDLC_REPO });
  expect(f.calls).toEqual([probeAt("/c2"), nextAt("/c2")]);
});

test("resume: no interview state means nothing to ask, so Tools as before; a failed read of next keeps that route (C-1)", async () => {
  let f = fake({ probe: [probe({ root: "/c3", intent: true, interview: false })], discover: [D0] });
  expect((await resume(f.call, "/c3")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c3"), act(["discover"], undefined, "/c3")]);

  f = fake({ probe: [probe({ root: "/c3", intent: true, interview: true })], "interview next": [{ code: "INTERVIEW_NOT_STARTED", message: "state.json is damaged" }], discover: [D0] });
  expect((await resume(f.call, "/c3")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c3"), nextAt("/c3"), act(["discover"], undefined, "/c3")]);
});

test("create: a refused pack is remembered for the folder, so reopening it goes to the packs question; other errors are not (C-1)", async () => {
  const f = fake({ "init --mode": [REFUSED, { code: "FACTORY_EXISTS", message: "efk.yaml exists" }] });
  await expect(create(f.call, "/c4", "folder")).rejects.toEqual(REFUSED);
  // efk has nothing open, but the folder's last Create was refused for its pack: the packs question, with efk's words.
  const g = fake({ probe: [probe({ root: "/c4", intent: true, interview: true })], "interview next": [FINISHED] });
  const r = await resume(g.call, "/c4");
  expect(r.view).toEqual({
    kind: "question",
    question: { id: "packs", pack: "generic", kind: "list", field: "packs", text: "Which pack should this factory use?", why: REFUSED.message, choices: ["sdlc"] },
  });
  expect(g.calls).toEqual([probeAt("/c4"), nextAt("/c4")]);
  // Another folder is unaffected.
  const other = fake({ probe: [probe({ root: "/c4-other", intent: true, interview: true })], "interview next": [FINISHED], discover: [D0] });
  expect((await resume(other.call, "/c4-other")).view).toEqual({ kind: "tools", discover: D0 });
  // A refusal for any other reason leaves nothing behind.
  await expect(create(f.call, "/c4-x", "folder")).rejects.toMatchObject({ code: "FACTORY_EXISTS" });
  const x = fake({ probe: [probe({ root: "/c4-x", intent: true, interview: true })], "interview next": [FINISHED], discover: [D0] });
  expect((await resume(x.call, "/c4-x")).view).toEqual({ kind: "tools", discover: D0 });
});

test("finish: interview done refused for the pack is remembered the same way, and a done that works forgets it (C-1)", async () => {
  const f = fake({ "interview done": [REFUSED, { done: true }], discover: [D0] });
  await expect(finish(f.call, "/c5")).rejects.toEqual(REFUSED);
  expect(f.calls).toEqual([act(["interview", "done"], undefined, "/c5")]); // refused: no discover
  const g = fake({ probe: [probe({ root: "/c5", intent: true, interview: true })], "interview next": [FINISHED] });
  expect(((await resume(g.call, "/c5")).view as { question: Question }).question.id).toBe("packs");
  // The interview is finished again (the pack was changed): the folder resumes at Tools.
  expect(await finish(f.call, "/c5")).toEqual({ kind: "tools", discover: D0 });
  const h = fake({ probe: [probe({ root: "/c5", intent: true, interview: true })], "interview next": [FINISHED], discover: [D0] });
  expect((await resume(h.call, "/c5")).view).toEqual({ kind: "tools", discover: D0 });
});

test("create: a Create that works forgets an earlier refusal for the folder (C-1)", async () => {
  const created: InitResult = { config: "/c6/.factory/efk.yaml", mode: "folder", harnesses: [] };
  const f = fake({ "init --mode": [REFUSED, created] });
  await expect(create(f.call, "/c6", "folder")).rejects.toEqual(REFUSED);
  expect(await create(f.call, "/c6", "folder")).toEqual({ kind: "register", created });
  const g = fake({ probe: [probe({ root: "/c6", intent: true, interview: true })], "interview next": [FINISHED], discover: [D0] });
  expect((await resume(g.call, "/c6")).view).toEqual({ kind: "tools", discover: D0 });
});

test("resume: a refusal remembered for the folder and an efk that asks packs again: efk's question, with the remembered message as its why (C-1)", async () => {
  await create(fake({ "init --mode": [REFUSED] }).call, "/c7", "folder").catch(() => undefined);
  const asked: Question = { ...PACKS, choices: ["sdlc"] };
  const f = fake({ probe: [probe({ root: "/c7", intent: true, interview: true })], "interview next": [{ done: false, question: asked }] });
  expect((await resume(f.call, "/c7")).view).toEqual({ kind: "question", question: { ...asked, why: REFUSED.message } });
  // Reopening through the picker is the same route: `load` resumes the folder and remembers it.
  const g = fake({ probe: [probe({ root: "/c7", intent: true, interview: true })], "interview next": [{ done: false, question: asked }] });
  expect((await load(g.call, "/c7")).view).toEqual({ kind: "question", question: { ...asked, why: REFUSED.message } });
  rememberRoot(null);
});

test("changePack: a refusal with an empty message gives the question neither a why nor choices (C-1)", async () => {
  const f = fake({ "interview next": [FINISHED] });
  const v = await changePack(f.call, "/c9", { code: "PACK_NOT_AVAILABLE", message: "" });
  expect(v.kind).toBe("question");
  const question = (v as { question: Question }).question;
  expect("why" in question).toBe(false);
  expect("choices" in question).toBe(false);
});

test("resume: a remembered refusal does not override a failed read of next: Tools, as before (C-1)", async () => {
  await create(fake({ "init --mode": [REFUSED] }).call, "/c10", "folder").catch(() => undefined);
  const f = fake({ probe: [probe({ root: "/c10", intent: true, interview: true })], "interview next": [{ code: "INTERVIEW_NOT_STARTED", message: "state.json is damaged" }], discover: [D0] });
  expect((await resume(f.call, "/c10")).view).toEqual({ kind: "tools", discover: D0 });
  expect(f.calls).toEqual([probeAt("/c10"), nextAt("/c10"), act(["discover"], undefined, "/c10")]);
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
