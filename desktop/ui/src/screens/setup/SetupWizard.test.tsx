import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { emptyWorkflow, type Discover, type InitResult, type Question, type Rec, type Review, type SetupError } from "@/setup";
import { CreateStep, FinishStep, FolderStep, FollowUpStep, LeaveGuard, QuestionStep, RegisteredStep, RegisterStep, RootLine, SETUP_COPY, SetupErrorLine, SetupWizard, ToolsStep, WorkflowStep } from "./SetupWizard";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
/** The `<button>` whose visible label is exactly `label` (a loading button also carries the spinner's hidden "Loading"). */
const button = (out: string, label: string) => [...out.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b).replace(/ Loading $/, "").trim() === label);
const count = (out: string, needle: string) => out.split(needle).length - 1;
const q = (over: Partial<Question> = {}): Question => ({ id: "goals", pack: "generic", kind: "text", field: "goals", text: "What is the question?", ...over });

test("RootLine: the folder, truncated and monospace, with Choose another folder… (AC-12 path line)", () => {
  const out = html(<RootLine root="/home/me/a-very/long/path/to/the/factory" />);
  const path = out.match(/<p[^>]*data-setup-root[^>]*>/)![0];
  for (const cls of ["m-0", "min-w-0", "flex-1", "truncate", "font-mono", "text-label", "text-ink-2"]) expect(path).toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
  expect(path).toContain('title="/home/me/a-very/long/path/to/the/factory"');
  expect(text(out)).toContain("/home/me/a-very/long/path/to/the/factory");
  expect(button(out, "Choose another folder…")).toBeDefined();
  expect(button(html(<RootLine root="/p" busy />), "Choose another folder…")).toContain('disabled=""');
});

test("FolderStep: the intro and Choose folder…; busy shows Checking the folder; an error shows its code (AC-12)", () => {
  const idle = html(<FolderStep />);
  expect(idle).toContain('data-setup-step="pick"');
  expect(text(idle)).toContain("Pick the folder this factory works in. EFK keeps its own files in a .factory folder inside it.");
  expect(button(idle, "Choose folder…")).toBeDefined();
  expect(text(idle)).not.toContain("Checking the folder");
  const busy = html(<FolderStep busy />);
  expect(text(busy)).toContain("Checking the folder");
  const failed = html(<FolderStep error={{ code: "SETUP_ROOT_INVALID", message: "m", remediation: "Pick a folder inside your home." }} />);
  expect(failed).toContain('role="alert"');
  expect(text(failed)).toContain("SETUP_ROOT_INVALID. m");
  expect(text(failed)).toContain("Pick a folder inside your home.");
});

test("FolderStep: the agent and terminal paths stay one click away, as a collapsed link above the footer (AC-3, D14)", () => {
  const out = html(<FolderStep />);
  expect(count(out, SETUP_COPY.otherWays)).toBe(1);
  expect(out).toContain('aria-expanded="false"');
  expect(out.indexOf(SETUP_COPY.otherWays)).toBeLessThan(out.indexOf("data-setup-actions"));
  expect(text(out)).not.toContain("efk interview start");
  // The busy line and the error stay above it too, so the footer is last.
  expect(out.indexOf("Checking the folder")).toBe(-1);
  const busy = html(<FolderStep busy error={{ code: "SETUP_ROOT_INVALID", message: "m" }} />);
  expect(busy.indexOf("Checking the folder")).toBeLessThan(busy.indexOf(SETUP_COPY.otherWays));
  expect(busy.indexOf('role="alert"')).toBeLessThan(busy.indexOf(SETUP_COPY.otherWays));
});

test("RegisteredStep: the folder is already a factory, with Open factory", () => {
  const out = html(<RegisteredStep name="marketing-site" />);
  expect(out).toContain('data-setup-step="registered"');
  expect(text(out)).toContain("This folder is already the factory marketing-site.");
  expect(button(out, "Open factory")).toBeDefined();
});

test("QuestionStep: a list without choices is a textarea with the one-per-line hint (AC-14)", () => {
  const out = html(<QuestionStep question={q({ kind: "list", text: "What are the goals?" })} value="" />);
  expect(out).toContain('data-setup-step="question"');
  expect(out).toContain("<textarea");
  expect(text(out)).toContain("One per line.");
  expect(text(out)).toContain("What are the goals?");
  expect(out).not.toContain("toggle-group");
});

test("QuestionStep: a list with choices is a multi toggle group with the order hint (AC-14)", () => {
  const out = html(<QuestionStep question={q({ kind: "list", choices: ["sdlc", "trading"] })} value={["trading"]} />);
  expect(out).toContain('role="group"');
  expect(count(out, 'data-slot="toggle-group-item"')).toBe(2);
  expect(text(out)).toContain("The order you pick them in is kept.");
  expect(text(out)).toContain("Pick one or more. The order you pick them in is kept.");
  expect(out).not.toContain("<textarea");
  expect(text(out)).not.toContain("One per line.");
  // The picked value is pressed, the other is not.
  expect(out).toMatch(/data-state="on"[^>]*data-slot="toggle-group-item"[^>]*>trading</);
  expect(out).toMatch(/data-state="off"[^>]*data-slot="toggle-group-item"[^>]*>sdlc</);
});

test("QuestionStep: a text question with choices is a single toggle group, no hint (AC-14)", () => {
  const out = html(<QuestionStep question={q({ kind: "text", choices: ["me", "efk"] })} value="me" />);
  expect(out).toContain('data-slot="toggle-group"');
  expect(out).toContain('role="radiogroup"');
  expect(count(out, 'data-slot="toggle-group-item"')).toBe(2);
  expect(text(out)).not.toContain("The order you pick them in is kept.");
  expect(text(out)).not.toContain("One per line.");
  expect(out).not.toContain("<textarea");
  expect(out).toMatch(/data-state="on"[^>]*data-slot="toggle-group-item"[^>]*>me</);
});

test("QuestionStep: any other text question is one input (AC-14)", () => {
  const out = html(<QuestionStep question={q({ kind: "text", text: "How often?" })} value="daily" />);
  expect(out).toContain("<input");
  expect(out).toContain('value="daily"');
  expect(out).not.toContain("<textarea");
  expect(out).not.toContain("toggle-group");
});

test("QuestionStep: the schedule gap question is cron + zone, a preview, and Next only with a preview (AC-14)", () => {
  const sched = q({ id: "wf.x.schedule", text: "Should EFK start it on a schedule?", optional: true });
  const bare = html(<QuestionStep question={sched} value="" cron="30 8 * * 1-5" zone="America/Los_Angeles" />);
  expect(text(bare)).toContain("Schedule (cron)");
  expect(text(bare)).toContain("Time zone");
  expect(bare).toContain('placeholder="30 8 * * 1-5"');
  expect(bare).toContain('value="America/Los_Angeles"');
  expect(button(bare, "I start it myself")).toBeDefined();
  expect(button(bare, "Next")).toContain('disabled=""');
  // The schedule question has its own answers: no Skip, no plain input, no toggles.
  expect(button(bare, "Skip")).toBeUndefined();
  expect(bare).not.toContain("<textarea");

  const previewed = html(<QuestionStep question={sched} value="" cron="30 8 * * 1-5" zone="America/Los_Angeles" preview={{ text: "At 08:30 on weekdays", next: ["2026-12-01 08:30"] }} />);
  expect(text(previewed)).toContain("At 08:30 on weekdays");
  expect(text(previewed)).toContain("Next: 2026-12-01 08:30");
  expect(button(previewed, "Next")).not.toContain('disabled=""');
});

test("QuestionStep: the preview's next run is shown in the chosen zone when efk gives a timestamp, as given otherwise", () => {
  const sched = q({ id: "wf.x.schedule", optional: true });
  const out = html(<QuestionStep question={sched} value="" cron="30 8 * * 1-5" zone="America/Los_Angeles" preview={{ text: "Every weekday (Mon–Fri) at 08:30", next: ["2026-11-30T16:30:00Z", "2026-12-01T16:30:00Z"] }} />);
  expect(text(out)).toContain("Next: Mon 30 Nov, 08:30");
  expect(text(out)).not.toContain("16:30:00Z");
});

test("QuestionStep: a preview error is shown inline and keeps Next off", () => {
  const sched = q({ id: "wf.x.schedule", optional: true });
  const out = html(<QuestionStep question={sched} value="" cron="not a cron" zone="UTC" previewError="Use 5 cron fields." />);
  expect(text(out)).toContain("Use 5 cron fields.");
  expect(out).toContain('role="alert"');
  expect(button(out, "Next")).toContain('disabled=""');
});

test("QuestionStep: Skip only for an optional question; why under the text; the error line (AC-14)", () => {
  expect(button(html(<QuestionStep question={q({ optional: true })} value="" />), "Skip")).toBeDefined();
  expect(button(html(<QuestionStep question={q()} value="x" />), "Skip")).toBeUndefined();
  expect(button(html(<QuestionStep question={q({ optional: false })} value="x" />), "Skip")).toBeUndefined();
  expect(text(html(<QuestionStep question={q({ why: "failure" })} value="" />))).toContain("failure");
  const err: SetupError = { code: "INTERVIEW_ANSWER_INVALID", message: "m", remediation: "Answer it." };
  const out = html(<QuestionStep question={q()} value="x" error={err} />);
  expect(out).toContain('role="alert"');
  expect(text(out)).toContain("INTERVIEW_ANSWER_INVALID. m");
  expect(text(out)).toContain("Answer it.");
});

test("QuestionStep: Next waits for an answer unless the question is optional (efk refuses an empty required answer)", () => {
  const next = (question: Question, value: string | string[]) => button(html(<QuestionStep question={question} value={value} />), "Next")!;
  expect(next(q(), "")).toContain('disabled=""');
  expect(next(q(), "   ")).toContain('disabled=""');
  expect(next(q(), "x")).not.toContain('disabled=""');
  expect(next(q({ kind: "list", choices: ["a", "b"] }), [])).toContain('disabled=""');
  expect(next(q({ kind: "list", choices: ["a", "b"] }), ["b"])).not.toContain('disabled=""');
  expect(next(q({ kind: "list" }), "")).toContain('disabled=""');
  expect(next(q({ optional: true }), "")).not.toContain('disabled=""');
});

test("QuestionStep: a busy Next shows the spinner; the secondary buttons are disabled", () => {
  const out = html(<QuestionStep question={q({ optional: true })} value="x" busy />);
  expect(button(out, "Next")).toContain('aria-busy="true"');
  expect(button(out, "Skip")).toContain('disabled=""');
  const sched = html(<QuestionStep question={q({ id: "wf.x.schedule" })} value="" busy preview={{ text: "t", next: [] }} />);
  expect(button(sched, "I start it myself")).toContain('disabled=""');
  expect(button(sched, "Next")).toContain('aria-busy="true"');
});

test("WorkflowStep: the required fields, one step, Add step and Save workflow (AC-15)", () => {
  const out = html(<WorkflowStep form={emptyWorkflow()} taken={[]} />);
  expect(out).toContain('data-setup-step="workflow"');
  const t = text(out);
  expect(t).toContain("Describe a workflow");
  expect(t).toContain("Something you do again and again that this factory should help with. EFK asks about the details next.");
  for (const label of ["Name", "What starts it", "Step 1", "Done when"]) expect(t).toContain(label);
  expect(button(out, "Add step")).toBeDefined();
  expect(button(out, "Save workflow")).toBeDefined();
  // One step cannot be removed; nothing to save yet is said by the form error, not by a disabled button.
  expect(out).not.toContain("Remove step");
  expect(button(out, "Save workflow")).not.toContain('disabled=""');
  expect(out).not.toContain('role="alert"');
});

test("WorkflowStep: every step has a Remove step n button once there are two; Add step stops at 20 (AC-15)", () => {
  const two = html(<WorkflowStep form={{ ...emptyWorkflow(), steps: ["a", "b"] }} taken={[]} />);
  expect(two).toContain('aria-label="Remove step 1"');
  expect(two).toContain('aria-label="Remove step 2"');
  expect(text(two)).toContain("Step 2");
  const twenty = html(<WorkflowStep form={{ ...emptyWorkflow(), steps: Array.from({ length: 20 }, (_, i) => `s${i}`) }} taken={[]} />);
  expect(button(twenty, "Add step")).toContain('disabled=""');
  expect(button(html(<WorkflowStep form={{ ...emptyWorkflow(), steps: Array.from({ length: 19 }, (_, i) => `s${i}`) }} taken={[]} />), "Add step")).not.toContain('disabled=""');
});

test("WorkflowStep: the form error is an alert; the typed values are in the fields (AC-15)", () => {
  const out = html(<WorkflowStep form={{ name: "Ship a PR", trigger: "on request", steps: ["write it"], doneWhen: "merged" }} taken={[]} formError="Say what starts it." />);
  expect(out).toContain('role="alert"');
  expect(text(out)).toContain("Say what starts it.");
  for (const v of ["Ship a PR", "on request", "write it", "merged"]) expect(out).toContain(`value="${v}"`);
  const efk = html(<WorkflowStep form={emptyWorkflow()} taken={[]} error={{ code: "WORKFLOW_INVALID", message: "m", remediation: "Fix the workflow." }} />);
  expect(text(efk)).toContain("WORKFLOW_INVALID. m");
  expect(text(efk)).toContain("Fix the workflow.");
});

test("WorkflowStep: Saved as shows the id efk will get, unique among taken; Cancel only when there are taken ids (AC-15)", () => {
  const form = { ...emptyWorkflow(), name: "Ship a PR" };
  const first = html(<WorkflowStep form={form} taken={[]} />);
  expect(text(first)).toContain("Saved as ship-a-pr");
  expect(text(first)).not.toContain("Saved as ship-a-pr-2");
  expect(button(first, "Cancel")).toBeUndefined();
  const second = html(<WorkflowStep form={form} taken={["ship-a-pr"]} />);
  expect(text(second)).toContain("Saved as ship-a-pr-2");
  expect(button(second, "Cancel")).toBeDefined();
  // No name yet: no id to announce.
  expect(text(html(<WorkflowStep form={emptyWorkflow()} taken={[]} />))).not.toContain("Saved as");
});

test("WorkflowStep: a busy save shows the spinner and disables Cancel", () => {
  const out = html(<WorkflowStep form={emptyWorkflow()} taken={["a"]} busy />);
  expect(button(out, "Save workflow")).toContain('aria-busy="true"');
  expect(button(out, "Cancel")).toContain('disabled=""');
});

test("FinishStep: the workflows by name, Add another workflow and Finish interview", () => {
  const out = html(<FinishStep names={["Ship a PR", "Weekly newsletter"]} />);
  expect(out).toContain('data-setup-step="finish"');
  expect(text(out)).toContain("Workflows");
  expect(text(out)).toContain("Ship a PR");
  expect(text(out)).toContain("Weekly newsletter");
  expect(button(out, "Add another workflow")).toBeDefined();
  expect(button(out, "Finish interview")).toBeDefined();
  expect(text(out)).not.toContain("Finding recommendations");
  const busy = html(<FinishStep names={["a"]} busy />);
  expect(text(busy)).toContain("Finding recommendations");
  expect(button(busy, "Add another workflow")).toContain('disabled=""');
  expect(button(busy, "Finish interview")).toContain('aria-busy="true"');
});

const DISCLOSURE = ["permission prompts turned off", "can read and change any file your user account can"];

test("FollowUpStep: the disclosure is shown before Ask my agent, in both variants (AC-16)", () => {
  for (const workflow of ["ship-pr", null]) {
    const out = html(<FollowUpStep workflow={workflow} name="Ship a PR" />);
    expect(out).toContain('data-setup-step="follow-up"');
    for (const s of DISCLOSURE) expect(text(out)).toContain(s);
    expect(text(out)).toContain("Ask my agent starts your agent CLI in the background with its permission prompts turned off, like the factory's own workers. It can read and change any file your user account can. EFK keeps only the questions it writes.");
    // The disclosure sits above the button that starts the run.
    expect(out.indexOf("permission prompts turned off")).toBeLessThan(out.indexOf(">Ask my agent</span></button>"));
  }
});

test("FollowUpStep: the title and intro name the workflow, or the goals for the intent pass (AC-16)", () => {
  const wf = text(html(<FollowUpStep workflow="ship-pr" name="Ship a PR" />));
  expect(wf).toContain("Follow-up questions for “Ship a PR”");
  expect(wf).toContain("Your agent CLI reads this workflow once and writes up to 5 questions about what is still unclear. It can take a few minutes.");
  const intent = text(html(<FollowUpStep workflow={null} name="your goals" />));
  expect(intent).toContain("Follow-up questions about your goals");
  expect(intent).toContain("Your agent CLI reads your answers once and writes up to 5 questions about what is still unclear. It can take a few minutes.");
  expect(intent).not.toContain("Follow-up questions for");
});

test("FollowUpStep: idle shows Ask my agent and neither Try again nor Continue without (AC-16)", () => {
  const out = html(<FollowUpStep workflow="ship-pr" name="Ship a PR" />);
  expect(button(out, "Ask my agent")).toBeDefined();
  expect(text(out)).not.toContain("Try again");
  expect(text(out)).not.toContain("Continue without follow-up questions");
  expect(out).not.toContain('role="alert"');
  expect(text(out)).not.toContain("Waiting for your agent CLI");
});

test("FollowUpStep: running shows the waiting state and no buttons that start a run (AC-16)", () => {
  const out = html(<FollowUpStep workflow="ship-pr" name="Ship a PR" running />);
  expect(text(out)).toContain("Waiting for your agent CLI");
  expect(text(out)).toContain("You can close this window. The questions are saved in the folder when your agent finishes.");
  expect(button(out, "Ask my agent")).toBeUndefined();
  expect(button(out, "Try again")).toBeUndefined();
  expect(button(out, "Continue without follow-up questions")).toBeUndefined();
  // The disclosure still shows: nothing about what the run does is ever hidden.
  for (const s of DISCLOSURE) expect(text(out)).toContain(s);
});

test("FollowUpStep: a failed run shows both buttons, the error line and the message with the log path (AC-16)", () => {
  const error: SetupError = { code: "INTERVIEW_CLARIFY_RUN_FAILED", message: "hermes exited 1; log: /p/.factory/interview/clarify/x/run.log", remediation: "Read the run log named in the message, then run `efk interview clarify --workflow <id> --run` again." };
  const out = html(<FollowUpStep workflow="x" name="X" error={error} />);
  expect(button(out, "Try again")).toBeDefined();
  expect(button(out, "Continue without follow-up questions")).toBeDefined();
  expect(button(out, "Ask my agent")).toBeUndefined();
  expect(out).toContain('role="alert"');
  expect(text(out)).toContain("INTERVIEW_CLARIFY_RUN_FAILED. Your agent CLI did not answer.");
  expect(text(out)).toContain("hermes exited 1; log: /p/.factory/interview/clarify/x/run.log");
  expect(out).toMatch(/<p class="m-0 text-caption text-ink-2 font-mono">hermes exited 1; log: \/p\/\.factory\/interview\/clarify\/x\/run\.log<\/p>/);
  for (const s of DISCLOSURE) expect(text(out)).toContain(s);
});

test("FollowUpStep: each failure code has its in-app line and never the CLI remediation (AC-16)", () => {
  const cli = "Run `efk interview clarify --workflow <id> --run` yourself";
  const lines: [string, string][] = [
    ["INTERVIEW_CLARIFY_RUN_FAILED", "Your agent CLI did not answer."],
    ["INTERVIEW_NO_HARNESS", "Your agent CLI did not answer."],
    ["INTERVIEW_CLARIFY_TIMEOUT", "Your agent CLI did not finish within 5 minutes."],
    ["INTERVIEW_CLARIFY_BUSY", "Your agent CLI is still working on this interview."],
  ];
  for (const [code, line] of lines) {
    const out = html(<FollowUpStep workflow="x" name="X" error={{ code, message: "the message", remediation: cli }} />);
    expect([code, text(out)]).toEqual([code, expect.stringContaining(`${code}. ${line}`)]);
    expect(out).not.toContain("efk interview clarify");
    expect(text(out)).not.toContain("yourself");
  }
});

test("FollowUpStep: BUSY has only Try again, and does not show the CLI command its message names (AC-16)", () => {
  const out = html(<FollowUpStep workflow="x" name="X" error={{ code: "INTERVIEW_CLARIFY_BUSY", message: "another `efk interview clarify --run` is running for /p/.factory", remediation: "wait" }} />);
  expect(button(out, "Try again")).toBeDefined();
  expect(button(out, "Continue without follow-up questions")).toBeUndefined();
  expect(out).not.toContain("efk interview clarify");
  expect(text(out)).toContain("Your agent CLI is still working on this interview.");
});

test("FollowUpStep: the timeout and no-harness messages are shown as the detail line", () => {
  const timeout = html(<FollowUpStep workflow="x" name="X" error={{ code: "INTERVIEW_CLARIFY_TIMEOUT", message: "hermes did not finish within 5m0s; log: /p/run.log" }} />);
  expect(text(timeout)).toContain("hermes did not finish within 5m0s; log: /p/run.log");
  const none = html(<FollowUpStep workflow="x" name="X" error={{ code: "INTERVIEW_NO_HARNESS", message: "no agent CLI on PATH (pi, hermes, claude, codex)" }} />);
  expect(text(none)).toContain("no agent CLI on PATH (pi, hermes, claude, codex)");
  expect(button(none, "Continue without follow-up questions")).toBeDefined();
});

test("FollowUpStep: any other failure keeps the generic error line and both buttons", () => {
  const out = html(<FollowUpStep workflow="x" name="X" error={{ code: "INTERVIEW_CLARIFY_INVALID", message: "bad shape", remediation: "Return only questions." }} />);
  expect(text(out)).toContain("INTERVIEW_CLARIFY_INVALID. bad shape");
  expect(text(out)).toContain("Return only questions.");
  expect(button(out, "Try again")).toBeDefined();
  expect(button(out, "Continue without follow-up questions")).toBeDefined();
});

test("FollowUpStep: a busy retry shows the spinner and disables Continue without", () => {
  const out = html(<FollowUpStep workflow="x" name="X" busy error={{ code: "INTERVIEW_CLARIFY_RUN_FAILED", message: "m" }} />);
  expect(button(out, "Try again")).toContain('aria-busy="true"');
  expect(button(out, "Continue without follow-up questions")).toContain('disabled=""');
  expect(button(html(<FollowUpStep workflow="x" name="X" busy />), "Ask my agent")).toContain('aria-busy="true"');
});

const rec = (over: Partial<Rec> & { id: string }): Rec => ({ kind: "catalogue", name: over.id, source: "catalogue", why: "w", ask: `Add ${over.id}?`, decision: "undecided", ...over });
const KIT = rec({ id: "gh-cli", kind: "catalogue", name: "GitHub CLI", ask: "Add the GitHub CLI?" });
const SKILL = rec({ id: "skill:a/b/c", kind: "skill", name: "brand-guidelines", ask: "Add the brand-guidelines skill?" });
const MCP = rec({ id: "mcp:github", kind: "mcp", name: "GitHub MCP", ask: "Add the GitHub MCP server?" });
const MCP_DECLINED = { ...MCP, decision: "declined" as const };
const row = (out: string, id: string) => {
  const i = out.indexOf(`data-rec="${id}"`);
  const stops = [out.indexOf("data-rec=", i + 1), out.indexOf("data-setup-footer", i + 1)].filter((n) => n > 0);
  return out.slice(i, stops.length ? Math.min(...stops) : undefined);
};

test("ToolsStep: a row per recommendation with its kind badge; declined shows its status; Continue waits (AC-17)", () => {
  const d: Discover = { recommendations: [KIT, SKILL, MCP_DECLINED], undecided: ["gh-cli", "skill:a/b/c"] };
  const out = html(<ToolsStep discover={d} />);
  expect(out).toContain('data-setup-step="tools"');
  const t = text(out);
  for (const s of ["Recommended tools and skills", "Each one is your call. Nothing is added unless you say yes.", "Kit", "Skill", "MCP server", "Declined", "Add the GitHub CLI?", "Add the brand-guidelines skill?"]) expect(t).toContain(s);
  expect(t).toContain("GitHub CLI");
  expect(button(out, "Continue")).toContain('disabled=""');
  expect(t).toContain("2 left to decide");
  // Undecided rows carry Add and No thanks; the decided row carries neither.
  expect(button(row(out, "gh-cli"), "Add")).toBeDefined();
  expect(button(row(out, "gh-cli"), "No thanks")).toBeDefined();
  expect(button(row(out, "skill:a/b/c"), "Add")).toBeDefined();
  expect(row(out, "mcp:github")).not.toContain("<button");
  expect(text(row(out, "mcp:github"))).toContain("Declined");
});

test("ToolsStep: an accepted row shows Added in the ok tone, a declined one the neutral tone (AC-17)", () => {
  const d: Discover = { recommendations: [{ ...KIT, decision: "accepted" }, MCP_DECLINED], undecided: [] };
  const out = html(<ToolsStep discover={d} />);
  expect(row(out, "gh-cli")).toMatch(/data-tone="ok"[^>]*>[\s\S]*?Added/);
  expect(row(out, "mcp:github")).toMatch(/data-tone="neutral"[^>]*>[\s\S]*?Declined/);
  expect(row(out, "gh-cli")).not.toContain("<button");
});

test("ToolsStep: with everything decided Continue is enabled and nothing is left to decide (AC-17)", () => {
  const d: Discover = { recommendations: [{ ...KIT, decision: "accepted" }, MCP_DECLINED], undecided: [] };
  const out = html(<ToolsStep discover={d} />);
  expect(button(out, "Continue")).not.toContain('disabled=""');
  expect(text(out)).not.toContain("left to decide");
  // Continue does not advance while a decision is still running.
  expect(button(html(<ToolsStep discover={d} busy />), "Continue")).toContain('disabled=""');
});

test("ToolsStep: an MCP row asks for the command after Add; Add server stays off until it is one program (AC-17)", () => {
  const d: Discover = { recommendations: [MCP], undecided: ["mcp:github"] };
  const closed = html(<ToolsStep discover={d} />);
  expect(text(closed)).not.toContain("Command that starts the server");
  expect(button(closed, "Add server")).toBeUndefined();
  const open = html(<ToolsStep discover={d} mcpOpen="mcp:github" command="" />);
  expect(text(open)).toContain("Command that starts the server");
  expect(text(open)).toContain("One program name or path, no arguments.");
  expect(button(open, "Add server")).toContain('disabled=""');
  expect(button(open, "No thanks")).toBeDefined();
  expect(button(open, "Add")).toBeUndefined();
  const good = html(<ToolsStep discover={d} mcpOpen="mcp:github" command="/usr/local/bin/buffer-mcp" />);
  expect(button(good, "Add server")).not.toContain('disabled=""');
  expect(good).not.toContain('aria-invalid="true"');
  const bad = html(<ToolsStep discover={d} mcpOpen="mcp:github" command="npx -y x" />);
  expect(button(bad, "Add server")).toContain('disabled=""');
  expect(bad).toContain('aria-invalid="true"');
  expect(text(bad)).toContain("Use one program name or path, with no spaces or arguments.");
  expect(text(bad)).not.toContain("One program name or path, no arguments.");
});

test("ToolsStep: a skill with audit warnings lists them and offers Add anyway (AC-17)", () => {
  const d: Discover = { recommendations: [SKILL], undecided: ["skill:a/b/c"] };
  const out = html(<ToolsStep discover={d} warnings={{ "skill:a/b/c": ["runs a script"] }} />);
  expect(text(out)).toContain("This skill has audit warnings:");
  expect(text(out)).toContain("runs a script");
  expect(button(out, "Add anyway")).toBeDefined();
  expect(button(out, "Add")).toBeUndefined();
  expect(button(out, "No thanks")).toBeDefined();
  // Warnings of another recommendation do not show here.
  const other = html(<ToolsStep discover={d} warnings={{ "skill:x/y/z": ["other"] }} />);
  expect(text(other)).not.toContain("This skill has audit warnings:");
  expect(button(other, "Add")).toBeDefined();
});

test("ToolsStep: with exactly one recommendation undecided Continue stays off and says so (AC-17)", () => {
  const out = html(<ToolsStep discover={{ recommendations: [KIT], undecided: [KIT.id] }} />);
  expect(button(out, "Continue")).toContain('disabled=""');
  expect(text(out)).toContain("1 left to decide");
});

test("ToolsStep: no recommendations says so, and Continue is enabled", () => {
  const out = html(<ToolsStep discover={{ recommendations: [], undecided: [] }} />);
  expect(text(out)).toContain("No recommendations for this factory.");
  expect(button(out, "Continue")).not.toContain('disabled=""');
});

test("ToolsStep: while a decision runs its own Add spins and every other button only waits (AC-17)", () => {
  const d: Discover = { recommendations: [KIT, SKILL], undecided: ["gh-cli", "skill:a/b/c"] };
  const out = html(<ToolsStep discover={d} busy pending="gh-cli" />);
  expect(button(row(out, "gh-cli"), "Add")).toContain('aria-busy="true"');
  expect(button(row(out, "gh-cli"), "Add")).not.toContain('disabled=""');
  expect(button(row(out, "gh-cli"), "No thanks")).toContain('disabled=""');
  expect(button(row(out, "skill:a/b/c"), "Add")).toContain('disabled=""');
  expect(button(row(out, "skill:a/b/c"), "Add")).not.toContain('aria-busy');
  expect(button(row(out, "skill:a/b/c"), "No thanks")).toContain('disabled=""');
  expect(button(out, "Continue")).toContain('disabled=""');
});

/** The kind card (a toggle-group item) whose bold title is `title`. */
const kind = (out: string, title: string) => [...out.matchAll(/<button[^>]*data-slot="toggle-group-item"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => b.includes(`>${title}</span>`));

test("CreateStep: Code is disabled and explained when the folder is not a git repo (AC-18)", () => {
  const out = html(<CreateStep git={false} mode="folder" />);
  expect(out).toContain('data-setup-step="create"');
  expect(kind(out, "Code")).toContain('disabled=""');
  expect(kind(out, "Folder")).not.toContain('disabled=""');
  expect(text(out)).toContain("This folder is not a git repo, so only Folder is available.");
  expect(text(out)).toContain("Review and create");
  expect(text(out)).toContain("A git repo. Each change ships as a pull request.");
  expect(text(out)).toContain("Plain files, no git. You approve each output.");
});

test("CreateStep: in a git repo both modes are open and Create factory waits for a pick (AC-18)", () => {
  const none = html(<CreateStep git mode={null} />);
  expect(kind(none, "Code")).not.toContain('disabled=""');
  expect(text(none)).not.toContain("only Folder is available");
  expect(button(none, "Create factory")).toContain('disabled=""');
  const picked = html(<CreateStep git mode="code" />);
  expect(button(picked, "Create factory")).not.toContain('disabled=""');
  expect(kind(picked, "Code")).toContain('data-state="on"');
  expect(kind(picked, "Folder")).toContain('data-state="off"');
  expect(button(html(<CreateStep git mode="code" busy />), "Create factory")).toContain('aria-busy="true"');
});

// ---- D6: one sticky footer per stage; the Actions inside Tools rows stay inline ----
test("StepFooter: Create has exactly one data-setup-actions, and Tools one sticky footer however many rows it lists (D6)", () => {
  expect(count(html(<CreateStep git mode="folder" />), "data-setup-actions")).toBe(1);
  const d: Discover = { recommendations: [KIT, SKILL], undecided: ["gh-cli", "skill:a/b/c"] };
  const tools = html(<ToolsStep discover={d} />);
  expect(count(tools, "sticky bottom-0")).toBe(1);
  expect(count(tools, "data-setup-actions")).toBe(1);
  // The rows keep their inline Add / No thanks, outside the footer; the footer keeps its marker.
  expect(button(row(tools, "gh-cli"), "Add")).toBeDefined();
  expect(row(tools, "gh-cli")).not.toContain("data-setup-actions");
  expect(row(tools, "skill:a/b/c")).not.toContain("data-setup-actions");
  expect(tools).toContain("data-setup-footer");
});

test("StepFooter: every step has exactly one, and it is the last thing in the step (D6)", () => {
  const sched = q({ id: "wf.x.schedule", optional: true });
  const steps: [string, string][] = [
    ["FolderStep", html(<FolderStep busy />)],
    ["RegisteredStep", html(<RegisteredStep name="n" />)],
    ["QuestionStep", html(<QuestionStep question={q()} value="x" />)],
    ["QuestionStep (schedule)", html(<QuestionStep question={sched} value="" />)],
    ["WorkflowStep", html(<WorkflowStep form={emptyWorkflow()} taken={[]} />)],
    ["FinishStep", html(<FinishStep names={["a"]} busy />)],
    ["FollowUpStep", html(<FollowUpStep workflow="x" name="X" />)],
    ["FollowUpStep (failed)", html(<FollowUpStep workflow="x" name="X" error={{ code: "INTERVIEW_CLARIFY_RUN_FAILED", message: "m" }} />)],
    ["ToolsStep", html(<ToolsStep discover={{ recommendations: [KIT], undecided: ["gh-cli"] }} />)],
    ["CreateStep", html(<CreateStep git mode="code" />)],
    ["RegisterStep", html(<RegisterStep />)],
  ];
  for (const [name, out] of steps) {
    expect([name, count(out, "data-setup-actions")]).toEqual([name, 1]);
    expect([name, count(out, "sticky bottom-0")]).toEqual([name, 1]);
    // Nothing (a spinner line, another row of buttons) follows it inside the step.
    expect([name, out.endsWith("</button></div></section>")]).toEqual([name, true]);
  }
  // A step that is running has nothing to press: no footer.
  expect(html(<FollowUpStep workflow="x" name="X" running />)).not.toContain("data-setup-actions");
});

// ---- T1.7: Review and create ----
const REVIEW: Review = {
  goals: ["Write a weekly digest", "Flag follow-ups"], never: ["Email people"], metrics: ["Time saved per week", "Outputs I approve"], constraints: [], cadence: "weekly", harness: "",
  repo: "", merge: "REVIEWED", workflows: [{ name: "Weekly digest", chain: ["Collect", "Write", "You: Approve and send"] }], added: 2, declined: 3,
};
/** The review card whose caption title is `title`: from its <h4> up to the next card's <h4> (or the end). */
const card = (out: string, title: string) => {
  const i = out.indexOf(`>${title}</h4>`);
  const next = out.indexOf("<h4", i);
  return out.slice(i, next > 0 ? next : undefined);
};

test("CreateStep: Review and create, four cards in order with a caption title each; goals and never as chips (AC-5)", () => {
  const out = html(<CreateStep git mode="code" review={REVIEW} />);
  expect(text(out)).toContain("Review and create");
  expect(text(out)).toContain("Nothing runs until you approve its config in the factory's Inbox.");
  expect([...out.matchAll(/<h4[^>]*>([^<]+)<\/h4>/g)].map((m) => m[1])).toEqual(["About", "Never without you", "Workflows", "Tools"]);
  for (const title of ["About", "Never without you", "Workflows", "Tools"]) {
    expect(out.match(new RegExp(`<h4[^>]*class="[^"]*\\btext-caption\\b[^"]*\\buppercase\\b[^"]*\\btracking-wide\\b[^"]*"[^>]*>${title}</h4>`))).not.toBeNull();
  }
  // Goals and never are accent chips: two goals and one never.
  expect(count(out, 'data-tone="accent"')).toBe(3);
  expect(text(card(out, "About"))).toContain("Write a weekly digest");
  expect(text(card(out, "Never without you"))).toContain("Email people");
  // The cards sit in one column below lg and two from lg.
  expect(out).toMatch(/<div[^>]*data-review-cards[^>]*class="[^"]*\bgrid-cols-1\b[^"]*\blg:grid-cols-2\b/);
  // PR 1 has no Edit link yet (PR 2 and PR 3 add them).
  expect(button(out, "Edit")).toBeUndefined();
});

test("CreateStep: the About card shows every About value, the defaulted ones too (AC-5)", () => {
  const about = text(card(html(<CreateStep git mode="code" review={REVIEW} />), "About"));
  expect(about).toContain("How you'll know it works: Time saved per week, Outputs I approve");
  expect(about).toContain("How often it works: Weekly");
  expect(about).toContain("Agent that runs it: Automatic");
  expect(about).toContain("Limits: none");
  expect(about).toContain("GitHub repo: this checkout's origin");
  expect(about).toContain("Who merges pull requests: I approve each");
  // Set values show as set: the option labels, the limits and the repo.
  const set = text(card(html(<CreateStep git mode="code" review={{ ...REVIEW, harness: "claude-code", constraints: ["No weekends", "Under $20"], repo: "o/r", merge: "AUTO", cadence: "on request" }} />), "About"));
  expect(set).toContain("Agent that runs it: Claude Code");
  expect(set).toContain("Limits: No weekends, Under $20");
  expect(set).toContain("GitHub repo: o/r");
  expect(set).toContain("Who merges pull requests: EFK merges");
  expect(set).toContain("How often it works: On request");
  expect(text(card(html(<CreateStep git mode="code" review={{ ...REVIEW, merge: "HUMAN" }} />), "About"))).toContain("Who merges pull requests: I merge");
  // An empty merge answer is efk's default, REVIEWED; a value this app does not know is shown as stored.
  expect(text(card(html(<CreateStep git mode="code" review={{ ...REVIEW, merge: "" }} />), "About"))).toContain("Who merges pull requests: I approve each");
  expect(text(card(html(<CreateStep git mode="code" review={{ ...REVIEW, merge: "SOMETHING", harness: "newcli" }} />), "About"))).toContain("Who merges pull requests: SOMETHING");
});

test("CreateStep: the GitHub repo line shows for a git folder only (AC-5, D10)", () => {
  expect(text(html(<CreateStep git mode="code" review={REVIEW} />))).toContain("GitHub repo");
  const folder = html(<CreateStep git={false} mode="folder" review={REVIEW} />);
  expect(text(folder)).not.toContain("GitHub repo");
  expect(text(folder)).toContain("Who merges pull requests");
});

test("CreateStep: an empty never list says only EFK's safeguards apply; workflows read name then chain; Tools shows the counts (AC-5)", () => {
  const out = html(<CreateStep git mode="code" review={{ ...REVIEW, never: [] }} />);
  expect(text(card(out, "Never without you"))).toContain("Only EFK's built-in safeguards (merges, posts, trades).");
  expect(count(out, 'data-tone="accent"')).toBe(2);
  const wf = text(card(out, "Workflows"));
  expect(wf).toContain("Weekly digest");
  expect(wf).toContain("Collect → Write → You: Approve and send");
  expect(text(card(out, "Tools"))).toContain("2 added · 3 declined");
  expect(text(card(html(<CreateStep git mode="code" review={{ ...REVIEW, workflows: [], added: 0, declined: 0 }} />), "Workflows"))).toContain("none");
});

test("CreateStep: without a review (a folder set up by hand) it is the kind choice and Create factory alone (AC-5)", () => {
  const out = html(<CreateStep git mode="folder" />);
  expect(out).not.toContain("<h4");
  expect(out).not.toContain("data-review-cards");
  expect(text(out)).toContain("What kind of factory is it?");
});

test("CreateStep: the kind is two cards with a bold title and a description; Code is off outside a git repo (D19)", () => {
  const out = html(<CreateStep git mode="folder" review={REVIEW} />);
  const items = [...out.matchAll(/<button[^>]*data-slot="toggle-group-item"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  expect(items).toHaveLength(2);
  expect(text(items[0])).toBe(" Code A git repo. Each change ships as a pull request. ");
  expect(text(items[1])).toBe(" Folder Plain files, no git. You approve each output. ");
  expect(items[0]).toMatch(/class="[^"]*\bh-auto\b[^"]*\bflex-col\b[^"]*\bitems-start\b[^"]*\brounded-md\b[^"]*\bp-4\b[^"]*\btext-left\b/);
  expect(out).toMatch(/<div[^>]*role="radiogroup"[^>]*class="[^"]*\bgrid\b[^"]*\bgrid-cols-2\b[^"]*\bgap-3\b/);
  // Folder is the pressed one; Code is off for a folder that is not a git repo.
  expect(items[1]).toContain('data-state="on"');
  expect(items[0]).toContain('data-state="off"');
  expect(html(<CreateStep git={false} mode="folder" />)).toMatch(/<button[^>]*disabled=""[^>]*data-slot="toggle-group-item"[^>]*>[\s\S]*?Code/);
  expect(html(<CreateStep git mode="code" />)).not.toMatch(/<button[^>]*disabled=""[^>]*data-slot="toggle-group-item"/);
});

test("RegisterStep: what init created, the roles' harnesses, and Add to EFK and open (AC-19)", () => {
  const created: InitResult = { config: "/p/.factory/efk.yaml", mode: "folder", harnesses: ["hermes"] };
  const out = html(<RegisterStep created={created} />);
  expect(out).toContain('data-setup-step="register"');
  const t = text(out);
  expect(t).toContain("Factory created");
  expect(t).toContain("Its roles run on hermes.");
  expect(t).toContain("Add it to EFK so it runs and shows here. Then approve its config in its Inbox.");
  expect(button(out, "Add to EFK and open")).toBeDefined();
  expect(text(html(<RegisterStep created={{ ...created, harnesses: ["claude-code", "codex"] }} />))).toContain("Its roles run on claude-code, codex.");
});

test("RegisterStep: no harness says so, for an empty list and for null (AC-19)", () => {
  for (const harnesses of [[], null]) {
    const out = html(<RegisterStep created={{ config: "c", mode: "code", harnesses }} />);
    expect(text(out)).toContain("No agent CLI found on PATH yet; set one in its config.");
    expect(text(out)).not.toContain("Its roles run on");
  }
  // A factory created earlier (resumed): no created box, the rest unchanged.
  const resumed = html(<RegisterStep />);
  expect(text(resumed)).not.toContain("Factory created");
  expect(button(resumed, "Add to EFK and open")).toBeDefined();
});

test("RegisterStep: once EFK added it but it is not listed yet, Check again replaces the install button (AC-19)", () => {
  const error: SetupError = { code: "SETUP_NOT_LISTED", message: "EFK added the factory, but it is not in the list yet. Check again in a few seconds." };
  const out = html(<RegisterStep added error={error} />);
  expect(button(out, "Check again")).toBeDefined();
  expect(button(out, "Add to EFK and open")).toBeUndefined();
  expect(text(out)).toContain("EFK added the factory, but it is not in the list yet. Check again in a few seconds.");
  expect(out).toContain('role="alert"');
  expect(button(html(<RegisterStep added busy />), "Check again")).toContain('aria-busy="true"');
  expect(button(html(<RegisterStep busy />), "Add to EFK and open")).toContain('aria-busy="true"');
});

test("SETUP_COPY: the browser-only line is the journey's (AC-20)", () => {
  expect(SETUP_COPY.browserOnly).toBe("Setting up in the app needs the EFK desktop app. In a browser, use your AI agent or a terminal.");
});

// ---- C-1: efk's message is shown ----
const REFUSED: SetupError = {
  code: "PACK_NOT_AVAILABLE",
  message: "the marketing pack is not built yet (planned for an unscheduled milestone); installed: sdlc",
  remediation: "This efk cannot compile that pack; the message names it, its milestone and the installed packs. The intent came from an older efk that asked for packs: answer what `efk interview next` asks, then run `efk interview done` (it no longer records packs), `efk discover` and `efk init`.",
};

/** The alert's own markup, up to the end of its element. */
const alertOf = (out: string) => {
  const at = out.indexOf('role="alert"');
  return at < 0 ? "" : out.slice(at, out.indexOf("</div>", at));
};

test("SetupErrorLine: PACK_NOT_AVAILABLE shows the pack efk refused and the installed one, then the remediation (C-1)", () => {
  const out = html(<SetupErrorLine error={REFUSED} />);
  expect(text(out)).toContain("PACK_NOT_AVAILABLE. the marketing pack is not built yet (planned for an unscheduled milestone); installed: sdlc");
  expect(text(out)).toContain("The intent came from an older efk that asked for packs");
  expect(count(out, 'role="alert"')).toBe(1);
  // The message first; the remediation is its own paragraph after it.
  expect(out.indexOf("installed: sdlc")).toBeLessThan(out.indexOf("The intent came from an older efk"));
  expect(out).toMatch(/<p class="m-0">PACK_NOT_AVAILABLE\. the marketing pack[^<]*<\/p><p class="m-0">This efk cannot compile that pack[^<]*<\/p>/);
});

// AC-13: a PACK_NOT_AVAILABLE from init (an intent an older efk wrote) reads clearly through the generic error line:
// the code, efk's message and its remediation, and no way to change the pack from here.
test("CreateStep: PACK_NOT_AVAILABLE from init shows the code, efk's message and its remediation, and no Change pack (AC-13)", () => {
  const out = html(<CreateStep git mode="code" error={REFUSED} />);
  expect(count(out, 'role="alert"')).toBe(1);
  expect(text(alertOf(out))).toContain("PACK_NOT_AVAILABLE. the marketing pack is not built yet (planned for an unscheduled milestone); installed: sdlc");
  expect(text(alertOf(out))).toContain("The intent came from an older efk that asked for packs: answer what `efk interview next` asks");
  expect(text(out)).not.toContain("Change pack");
  expect(button(out, "Change pack")).toBeUndefined();
  expect(button(out, "Create factory")).toContain('data-variant="primary"');
});

test("SetupErrorLine: an error with no remediation of its own shows its message once; a code with an in-app line shows that line (C-1)", () => {
  const bridge = html(<SetupErrorLine error={{ code: "SETUP_ROOT_INVALID", message: "Pick a folder inside your home." }} />);
  expect(text(bridge)).toContain("SETUP_ROOT_INVALID. Pick a folder inside your home.");
  expect(count(bridge, "Pick a folder inside your home.")).toBe(1);
  expect(count(bridge, "<p")).toBe(1);
  // remediationFor also knows the app's own codes: their line follows the message.
  const mapped = html(<SetupErrorLine error={{ code: "STATUS_CHANGED", message: "task t1 is now released" }} />);
  expect(text(mapped)).toContain("STATUS_CHANGED. task t1 is now released");
  expect(text(mapped)).toContain("The task changed since you opened this. Check its new status, then try again.");
  // A remediation that repeats the message is not shown twice; an empty message shows the code alone.
  expect(count(html(<SetupErrorLine error={{ code: "X", message: "same", remediation: "same" }} />), "same")).toBe(1);
  expect(text(html(<SetupErrorLine error={{ code: "X", message: "" }} />)).trim()).toBe("X");
});

test("every step that shows an error shows efk's message, then its remediation on its own line (C-1)", () => {
  const err: SetupError = { code: "INTERVIEW_INCOMPLETE", message: "unanswered: sdlc.repo", remediation: "Answer the open question first." };
  const sched = q({ id: "wf.x.schedule", optional: true });
  const steps: [string, string][] = [
    ["FolderStep", html(<FolderStep error={err} />)],
    ["QuestionStep", html(<QuestionStep question={q()} value="x" error={err} />)],
    ["QuestionStep (schedule)", html(<QuestionStep question={sched} value="" error={err} />)],
    ["WorkflowStep", html(<WorkflowStep form={emptyWorkflow()} taken={[]} error={err} />)],
    ["FinishStep", html(<FinishStep names={["a"]} error={err} />)],
    ["ToolsStep", html(<ToolsStep discover={{ recommendations: [], undecided: [] }} error={err} />)],
    ["CreateStep", html(<CreateStep git mode="code" error={err} />)],
    ["RegisterStep", html(<RegisterStep error={err} />)],
    ["FollowUpStep (a code with no in-app line)", html(<FollowUpStep workflow="x" name="X" error={err} />)],
  ];
  for (const [name, out] of steps) {
    const a = alertOf(out);
    expect([name, text(a)]).toEqual([name, expect.stringContaining("INTERVIEW_INCOMPLETE. unanswered: sdlc.repo")]);
    expect([name, text(a)]).toEqual([name, expect.stringContaining("Answer the open question first.")]);
    expect([name, a.indexOf("unanswered: sdlc.repo") < a.indexOf("Answer the open question first.")]).toEqual([name, true]);
    expect([name, count(out, 'role="alert"')]).toEqual([name, 1]);
  }
});

test("CreateStep: any other state keeps Create factory as the only, primary action (C-1)", () => {
  for (const error of [undefined, null, { code: "FACTORY_EXISTS", message: "efk.yaml exists", remediation: "Edit it." }]) {
    const out = html(<CreateStep git mode="code" error={error} />);
    expect(button(out, "Change pack")).toBeUndefined();
    expect(button(out, "Create factory")).toContain('data-variant="primary"');
  }
});

const bridge = { call: async () => ({}), pick: async () => null, onOpened: () => undefined, onClose: () => undefined };

test("SetupWizard with a pack: Starting from: <name> in the modal's header on the pick view (AC-15)", () => {
  const out = html(<SetupWizard {...bridge} pack={{ id: "weekly-newsletter", name: "Weekly newsletter" }} />);
  expect(text(out.match(/<header[\s\S]*?<\/header>/)![0])).toContain("Starting from: Weekly newsletter");
  expect(out).not.toContain("data-setup-pack");
  expect(text(out)).toContain(SETUP_COPY.chooseFolder);
});

test("SetupWizard is the modal: dialog, stage rail with the Folder stage current, the step in the body (AC-1)", () => {
  const out = html(<SetupWizard {...bridge} />);
  expect(out).toMatch(/^<dialog[^>]*data-wizard-modal=""/);
  expect(text(out.match(/<header[\s\S]*?<\/header>/)![0])).toContain(SETUP_COPY.modalTitle);
  expect([...out.matchAll(/data-stage="([A-Za-z]+)" data-state="([a-z]+)"/g)].map((m) => m[2])).toEqual(["current", "upcoming", "upcoming", "upcoming", "upcoming"]);
  expect(out).toMatch(/<nav[^>]*aria-label="Setup steps"[\s\S]*data-stage="Folder"/);
  expect(out.indexOf("data-wizard-body")).toBeLessThan(out.indexOf('data-setup-step="pick"'));
  // No bar and no inert step until there is unsent work to lose.
  expect(out).not.toContain("inert");
  expect(text(out)).not.toContain(SETUP_COPY.closeDirty);
});

// ---- D4b: the unsent-work bar ----
test("LeaveGuard: no bar and a live step until a close or folder switch needs asking", () => {
  const out = html(<LeaveGuard confirm={false}><p data-step="s">step</p></LeaveGuard>);
  expect(out).not.toContain("inert");
  expect(out).not.toContain("role=\"alert\"");
  expect(out).toMatch(/^<div class="[^"]*">\s*<p data-step="s">step<\/p><\/div>$/);
});

test("LeaveGuard: asked to close, it shows the warning bar with Keep editing and Close, and the step below is inert (AC-16b, D4b)", () => {
  const out = html(<LeaveGuard confirm="close"><p data-step="s">step</p></LeaveGuard>);
  expect(text(out)).toContain("Close and lose your unsaved changes?");
  expect(button(out, "Keep editing")).toContain('data-variant="secondary"');
  expect(button(out, "Close")).toContain('data-variant="ghost"');
  expect(button(out, "Choose another folder")).toBeUndefined();
  // The bar is a warning strip (rounded-md border border-warn-ink bg-warn-fill p-3 flex items-center gap-3) above the step.
  const bar = out.match(/^<div[^>]*role="alert"[^>]*>/)![0];
  for (const cls of ["rounded-md", "border", "border-warn-ink", "bg-warn-fill", "p-3", "flex", "items-center", "gap-3"]) expect(bar).toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
  expect(out.indexOf('role="alert"')).toBeLessThan(out.indexOf("data-step"));
  // The step sits in an inert wrapper; the bar itself is not inert.
  expect(out).toMatch(/<div inert="" class="[^"]*">\s*<p data-step="s">step<\/p><\/div>$/);
  expect(out.slice(0, out.indexOf("<div inert"))).not.toContain("inert");
});

test("LeaveGuard: asked to choose another folder, the copy and the button name that (AC-16b, D4b)", () => {
  const out = html(<LeaveGuard confirm="folder"><p data-step="s">step</p></LeaveGuard>);
  expect(text(out)).toContain("Choose another folder and lose your unsaved changes?");
  expect(text(out)).not.toContain("Close and lose");
  expect(button(out, "Choose another folder")).toContain('data-variant="ghost"');
  expect(button(out, "Keep editing")).toContain('data-variant="secondary"');
  expect(button(out, "Close")).toBeUndefined();
  expect(out).toContain('<div inert="" class="');
});

test("LeaveGuard: the step fills the body, so a short step's footer sits at the bottom of the window and not under its text (D6)", () => {
  // The wrapper grows and is a column, and its step (a <section>) grows: the footer's mt-auto then has room to push.
  for (const confirm of [false, "close"] as const) {
    const wrap = html(<LeaveGuard confirm={confirm}><section>s</section></LeaveGuard>).match(/<div(?: inert="")? class="([^"]*)">/)![1].split(" ");
    expect(wrap).toEqual(expect.arrayContaining(["flex", "flex-1", "flex-col"]));
    expect(wrap.some((c) => c.startsWith("[&amp;&gt;section]:flex-1"))).toBe(true);
  }
});

test("SetupWizard without a pack has no Starting from line", () => {
  expect(html(<SetupWizard {...bridge} />)).not.toContain("Starting from");
});

test("SetupErrorLine: MARKET_FOLDER_IN_USE shows its code and remediation (AC-15)", () => {
  const out = html(<SetupErrorLine error={{ code: "MARKET_FOLDER_IN_USE", message: "This folder already has an interview or a factory.", remediation: "Install a pack into a folder with no interview, intent or factory yet: pick another folder." }} />);
  expect(text(out)).toContain("MARKET_FOLDER_IN_USE. This folder already has an interview or a factory.");
  expect(text(out)).toContain("Install a pack into a folder with no interview, intent or factory yet: pick another folder.");
});
