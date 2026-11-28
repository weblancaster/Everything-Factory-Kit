import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARGV, answerText, isScheduleQuestion, setupError, workflowBody, workflowFormError, workflowId, type Question, type WorkflowForm } from "./setup";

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
