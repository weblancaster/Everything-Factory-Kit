import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Call } from "./actions";
import {
  ARGV, addWorkflow, answer, answerText, create, decide, finish, followUp, followUpKey, inflight, inflightStore, isMcpCommand, isScheduleQuestion, lastRoot, listedId, load, preview, register, rememberRoot,
  resume, route, saveWorkflow, setupError, skipFollowUp, workflowBody, workflowFormError, workflowId,
  type Decision, type Discover, type InitResult, type InterviewNext, type Question, type SetupProbe, type WorkflowForm,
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

  // the interview is done (intent.yaml exists): the tools step reads discover.
  const d = { recommendations: [], undecided: [] };
  f = fake({ probe: [probe({ intent: true, interview: true })], discover: [d] });
  expect((await resume(f.call, "/p")).view).toEqual({ kind: "tools", discover: d });
  expect(f.calls).toEqual([PROBE, act(["discover"])]);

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
