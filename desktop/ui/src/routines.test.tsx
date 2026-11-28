import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AppShell } from "@/components/shell/AppShell";
import { RoutineSheet, RoutinesView, RoutineSheetView, ROUTINES_COPY } from "./screens/Routines";
import { shellViews } from "./screens/LiveInbox";
import { FULL } from "./screens/overview.fixtures";
import { parseRoute, resolveRoute, routinesHash, switchHash } from "./routes";
import { approveArgv } from "./actions";
import {
  emptyForm, emptyTask, fmtWhen, formZone, onlyNonEmpty, formFromShow, lockScroll, parseRoutineError, presetCron, producerRoles, loadRoutinePreview, routineDecideArgv, routineFormToFile, sheetPreviewArgv, toFieldError, zoneLongName,
  type RoutineForm, type RoutineRow, type RoutineShow,
} from "./routines";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const ZONE = "America/Los_Angeles";

const NEXT = Date.UTC(2026, 10, 23, 17, 0) / 1000; // Mon 23 Nov 2026 09:00 PST
const ROWS: RoutineRow[] = [
  { id: "nightly", status: "approved", schedule: "0 9 * * 1", timezone: ZONE, tier: "AUTO", task_count: 2, text: "Every Monday at 09:00", next_unix: NEXT, last_due_unix: NEXT - 604800, last_plan_id: "nightly-20261116T1700", last_run_status: "released", last_skip_reason: null },
  { id: "weekly-report", status: "draft", schedule: "0 8 * * 5", timezone: ZONE, tier: "HUMAN", task_count: 1, text: "Every Friday at 08:00", next_unix: null, last_due_unix: null, last_plan_id: null, last_run_status: null, last_skip_reason: null },
  { id: "cleanup", status: "paused", schedule: "30 1 * * *", timezone: ZONE, tier: "REVIEWED", task_count: 3, text: "Every day at 01:30", next_unix: null, last_due_unix: NEXT - 86400, last_plan_id: "cleanup-20261122T0930", last_run_status: "running", last_skip_reason: "previous run active" },
];

test("AC-13: Routines is a sidebar view in the shell, current when open", () => {
  const views = shellViews("f1", FULL);
  expect(views.map((v) => v.id)).toContain("routines");
  expect(views.find((v) => v.id === "routines")!.href).toBe("#f/f1/routines");
  const out = html(<AppShell factories={[]} current="f1" views={views} view="routines" controls={{ daemon: "running", killswitch: false }}><RoutinesView rows={ROWS} zone={ZONE} /></AppShell>);
  expect(out).toMatch(/href="#f\/f1\/routines" aria-current="page"[^>]*>[\s\S]*?Routines</);
  expect(out.match(/aria-current="page"/g)?.length).toBe(1);
  expect(out).toMatch(/<h1[^>]*>Routines<\/h1>/);
});

test("routes: routines tab round-trips and keeps the factory when switching", () => {
  expect(parseRoute("#f/a/routines")).toEqual({ kind: "routines", id: "a" });
  expect(parseRoute("#routines")).toEqual({ kind: "routines", id: null });
  expect(routinesHash("a b")).toBe("#f/a%20b/routines");
  expect(switchHash({ kind: "routines", id: "a" }, "b")).toBe("#f/b/routines");
  const rows = [{ id: "a", name: "a", root: "/a", valid: true, missing: false }];
  expect(resolveRoute({ kind: "routines", id: "a" }, rows, null)).toEqual({ kind: "routines", id: "a" });
  expect(resolveRoute({ kind: "routines", id: "zzz" }, rows, null)).toEqual({ kind: "factories", notice: true });
});

test("AC-14: one row per routine with schedule, next/last run in the user's zone, pill tone and actions per status", () => {
  const out = html(<RoutinesView rows={ROWS} zone={ZONE} nowMs={NEXT * 1000 - 4 * 86400000} actions={{ call: async () => null, factory: "f1", onDone: () => undefined }} />);
  expect(out.match(/data-routine="/g)?.length).toBe(3);
  const row = (id: string) => out.match(new RegExp(`<tr[^>]*data-routine="${id}"[\\s\\S]*?</tr>`))![0];
  const nightly = text(row("nightly"));
  expect(nightly).toContain("2 tasks · tier AUTO");
  expect(nightly).toContain("Every Monday at 09:00");
  expect(row("nightly")).toContain("0 9 * * 1");
  expect(nightly).toContain("Mon 23 Nov, 09:00");
  expect(nightly).toContain("in 4 days");
  expect(nightly).toContain("nightly-20261116T1700 Released");
  expect(row("nightly")).toContain('data-status="ok"');
  expect(nightly).toContain("Active");
  expect(nightly).toContain("Edit");
  expect(nightly).toContain("Pause");
  expect(nightly).not.toContain("Approve");
  const draft = text(row("weekly-report"));
  expect(draft).toContain("1 task · tier HUMAN");
  expect(draft).toContain("Never run");
  expect(draft).toContain("Needs approval");
  expect(row("weekly-report")).toContain('data-status="human"');
  expect(draft).toContain("Approve");
  expect(draft).toContain("—");
  const paused = text(row("cleanup"));
  expect(row("cleanup")).toContain('data-status="warn"');
  expect(paused).toContain("Paused");
  expect(paused).toContain("Resume");
  expect(paused).toContain("Skipped — previous run active");
  expect(paused).not.toContain("Pause ");
  expect(text(out)).toContain("Times are in your time zone (Pacific Standard Time).");
  expect(text(out)).toContain("Scheduled routines");
  expect(out).toContain("New routine");
});

test("AC-14: empty, loading and error states", () => {
  const empty = html(<RoutinesView rows={[]} zone={ZONE} />);
  expect(text(empty)).toContain(ROUTINES_COPY.emptyTitle);
  expect(empty).toContain("+ New routine");
  expect(html(<RoutinesView loading zone={ZONE} />)).toContain('aria-busy="true"');
  const err = html(<RoutinesView error={{ code: "NOT_A_FACTORY", message: "x" }} zone={ZONE} />);
  expect(text(err)).toContain("Couldn't read the routines. NOT_A_FACTORY");
  expect(text(err)).toContain("Run `efk interview start` in this folder, then `efk init`.");
  expect(text(html(<RoutinesView rows={ROWS} stale staleMinutes={3} zone={ZONE} />))).toContain("Stale · updated 3 min ago");
});

const sheet = (mode: "new" | "edit", form = emptyForm("engineer")) =>
  html(<RoutineSheetView mode={mode} form={form} roles={["engineer", "legacy"]} zone={ZONE} preview={{ text: "Every day at 09:00", next: ["2026-11-19T17:00:00Z"] }} />);

test("AC-15: sheet is a dialog, 480px, with its own scroll; edit opens with values and a read-only id", () => {
  const n = sheet("new");
  expect(n).toContain('role="dialog"');
  expect(n).toContain("w-120");
  expect(n).toMatch(/data-sheet-body[^>]*class="[^"]*overflow-y-auto[^"]*overscroll-contain/);
  expect(text(n)).toContain("New routine");
  expect(text(n)).toContain("Saved as a draft; it runs only after you approve it.");
  expect(text(n)).toContain("Create draft");
  expect(text(n)).toContain("Every day at 09:00 · 0 9 * * *");
  const form = formFromShow({ ...ROWS[0], tasks: [{ id: "a", role: "engineer", description: "Do a" }, { id: "b", role: "engineer", description: "Do b", depends_on: ["a"] }] });
  const e = sheet("edit", form);
  expect(text(e)).toContain("Edit routine");
  expect(text(e)).toContain("Saving sends it back for your approval; it keeps its run history.");
  expect(text(e)).toContain("Save changes");
  expect(e).toMatch(/<input [^>]*id="routine-id"[^>]*readOnly=""/);
  expect(e).toContain("Do b");
  expect(e).toContain('value="0 9 * * 1"');
  expect(e).toContain("+ Add task");
  expect(e).toContain("Merge rule");
  for (const t of ["AUTO", "REVIEWED", "HUMAN"]) expect(e).toContain(`>${t}<`);
});

test("AC-15: scroll lock sets overflow hidden and restores the previous value", () => {
  const doc = { body: { style: { overflow: "scroll" } } };
  const unlock = lockScroll(doc);
  expect(doc.body.style.overflow).toBe("hidden");
  unlock();
  expect(doc.body.style.overflow).toBe("scroll");
  const bare = { body: { style: { overflow: "" } } };
  lockScroll(bare)();
  expect(bare.body.style.overflow).toBe("");
});

test("AC-17: role select lists PRODUCE and legacy empty-stage roles, never PLAN or VERIFY", () => {
  const roles = producerRoles({ engineer: { stage: "PRODUCE" }, legacy: {}, planner: { stage: "PLAN" }, reviewer: { stage: "VERIFY" }, plan_reviewer: { stage: "PLAN_REVIEW" } });
  expect(roles).toEqual(["engineer", "legacy"]);
  const out = html(<RoutineSheetView mode="new" form={emptyForm(roles[0])} roles={roles} zone={ZONE} />);
  const select = out.match(/<select [^>]*id="task-role-0"[\s\S]*?<\/select>/)![0];
  expect(select).toContain(">engineer<");
  expect(select).toContain(">legacy<");
  expect(select).not.toContain("planner");
  expect(select).not.toContain("reviewer");
  expect(producerRoles(null)).toEqual([]);
});

test("AC-16: routineFormToFile builds the file body with the zone", () => {
  const body = JSON.parse(routineFormToFile({
    id: " nightly ", cron: " 0 9 * * 1 ", tier: "REVIEWED",
    tasks: [{ id: "a", role: "engineer", description: " Do a ", after: "" }, { id: "b", role: "", description: "", after: "a" }],
  }, "America/Los_Angeles"));
  expect(body).toEqual({
    id: "nightly", schedule: "0 9 * * 1", timezone: "America/Los_Angeles", tier: "REVIEWED",
    tasks: [{ id: "a", role: "engineer", description: "Do a" }, { id: "b", depends_on: ["a"] }],
  });
  expect(body.timezone).not.toBe("Local");
});

test("AC-16: parseRoutineError maps CLI codes to fields", () => {
  expect(parseRoutineError("SCHEDULE_INVALID", "bad cron").field).toBe("schedule");
  expect(parseRoutineError("ROUTINE_EXISTS").field).toBe("id");
  expect(parseRoutineError("ROUTINE_EXISTS").message).toContain("already exists");
  expect(parseRoutineError("ROUTINE_INVALID", "routine id \"a b\": use letters").field).toBe("id");
  expect(parseRoutineError("ROUTINE_INVALID", "task a: unknown role x").field).toBe("tasks");
  expect(parseRoutineError("COMMAND_FAILED", "boom")).toEqual({ field: "form", message: "boom" });
});

test("approval argv for routines and the zone helpers", () => {
  expect(routineDecideArgv("n", "draft", "t1")).toEqual(["routine", "approve", "n", "--confirm", "t1"]);
  expect(routineDecideArgv("n", "paused", "t1")).toEqual(["routine", "resume", "n", "--confirm", "t1"]);
  expect(approveArgv({ id: "routine:n", kind: "routine-approve", title: "" }, "t")).toEqual(["routine", "approve", "n", "--confirm", "t"]);
  expect(presetCron("weekly", { minute: 30, hour: 8, dow: 5, dom: 1 })).toBe("30 8 * * 5");
  expect(presetCron("hourly", { minute: 15, hour: 8, dow: 5, dom: 1 })).toBe("15 * * * *");
  expect(fmtWhen(NEXT, ZONE)).toBe("Mon 23 Nov, 09:00");
  expect(fmtWhen(NEXT, "Asia/Tokyo")).toBe("Tue 24 Nov, 02:00");
  expect(zoneLongName(ZONE, new Date(NEXT * 1000))).toBe("Pacific Standard Time");
});

test("AC-8: toggle groups ignore the empty value so a pressed item cannot be cleared", () => {
  let tier = "AUTO";
  const change = onlyNonEmpty((v) => { tier = v; });
  change("");
  expect(tier).toBe("AUTO");
  change("HUMAN");
  expect(tier).toBe("HUMAN");
});

test("AC-9: invalid routine cron renders aria-invalid=\"true\"", () => {
  const roles = ["engineer"];
  const err = { field: "schedule" as const, message: "bad cron" };
  const out = html(<RoutineSheetView mode="new" form={emptyForm(roles[0])} roles={roles} zone={ZONE} error={err} />);
  expect(out).toMatch(/<input [^>]*id="routine-cron"[^>]*aria-invalid="true"/);
  expect(out).toContain('aria-describedby="routine-cron-error"');
  expect(out).toContain('id="routine-cron-error"');
});

// A routine `efk init` compiled from a workflow: title, context, a workflow on every task, and a
// task with two dependencies (the form shows only the first, as "After").
const COMPILED: RoutineShow = {
  ...ROWS[0], id: "wf-scan", schedule: "30 8 * * 1-5", timezone: "America/New_York", tier: "REVIEWED", task_count: 4,
  title: "Morning watchlist scan", context: "Workflow \"Morning watchlist scan\".\nClarified: use Yahoo\n",
  tasks: [
    { id: "s0", role: "wf-scan-s0", description: "Pull movers.", workflow: "scan" },
    { id: "s1", role: "wf-scan-s1", description: "Rank them.", depends_on: ["s0"], workflow: "scan" },
    { id: "s2", role: "wf-scan-s2", description: "Pick five.", depends_on: ["s0"], workflow: "scan" },
    { id: "s3", role: "wf-scan-s3", description: "Write the journal.", depends_on: ["s1", "s2"], workflow: "scan" },
  ],
};
type FileTask = { id: string; role?: string; description?: string; depends_on?: string[]; workflow?: string };
const saved = (form: RoutineForm) => JSON.parse(routineFormToFile(form, "America/New_York")) as { title?: string; context?: string; tasks: FileTask[] };
const deps = (form: RoutineForm, id: string) => saved(form).tasks.find((t) => t.id === id)?.depends_on;
const withTask = (form: RoutineForm, id: string, patch: Partial<RoutineForm["tasks"][number]>): RoutineForm =>
  ({ ...form, tasks: form.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });

test("AC-11: editing a compiled routine keeps its title, context, each task's workflow and every dependency", () => {
  const body = saved(formFromShow(COMPILED));
  expect(body.title).toBe("Morning watchlist scan");
  expect(body.context).toBe("Workflow \"Morning watchlist scan\".\nClarified: use Yahoo\n");
  expect(body.tasks.map((t) => t.workflow)).toEqual(["scan", "scan", "scan", "scan"]);
  expect(body.tasks.find((t) => t.id === "s3")).toEqual({ id: "s3", role: "wf-scan-s3", description: "Write the journal.", depends_on: ["s1", "s2"], workflow: "scan" });
  expect(body.tasks.find((t) => t.id === "s0")?.depends_on).toBeUndefined();
});

test("AC-11: clearing After drops only the first dependency", () => {
  expect(deps(withTask(formFromShow(COMPILED), "s3", { after: "" }), "s3")).toEqual(["s2"]);
  expect(deps(withTask(formFromShow(COMPILED), "s1", { after: "" }), "s1")).toBeUndefined();
});

test("AC-11: replacing After keeps the hidden dependencies after it, once each", () => {
  expect(deps(withTask(formFromShow(COMPILED), "s3", { after: "s0" }), "s3")).toEqual(["s0", "s2"]);
  expect(deps(withTask(formFromShow(COMPILED), "s3", { after: "s2" }), "s3")).toEqual(["s2"]);
  expect(deps(withTask(formFromShow(COMPILED), "s3", { after: " s3 " }), "s3")).toEqual(["s2"]);
  const padded = { ...emptyForm("engineer"), tasks: [{ ...emptyTask("engineer"), id: " a " }, { ...emptyTask("engineer"), id: "b", after: " a " }] };
  expect(deps(padded, "b")).toEqual(["a"]);
});

// A dependency on a task that is no longer in the form (deleted or renamed) is kept, so `routine edit`
// refuses the save and names it (ROUTINE_INVALID ... names no task), as before #518; nothing is
// dropped silently.
test("a dependency on a deleted task is kept, so the CLI refuses the save and names it", () => {
  const form = formFromShow(COMPILED);
  const without = (id: string) => saved({ ...form, tasks: form.tasks.filter((t) => t.id !== id) });
  expect(without("s2").tasks.map((t) => t.id)).toEqual(["s0", "s1", "s3"]);
  expect(without("s2").tasks.find((t) => t.id === "s3")?.depends_on).toEqual(["s1", "s2"]);
  expect(without("s1").tasks.find((t) => t.id === "s3")?.depends_on).toEqual(["s1", "s2"]);
});

test("renaming a task keeps the other tasks' dependencies on its old id, shown or hidden", () => {
  const form = formFromShow(COMPILED);
  expect(deps(withTask(form, "s1", { id: "s1-rank" }), "s3")).toEqual(["s1", "s2"]);
  expect(deps(withTask(form, "s2", { id: "s2-pick" }), "s3")).toEqual(["s1", "s2"]);
  expect(parseRoutineError("ROUTINE_INVALID", 'task s3: depends_on "s1" names no task of plan wf-scan')).toEqual({ field: "tasks", message: 'task s3: depends_on "s1" names no task of plan wf-scan' });
});

test("AC-11: a task added to a one-workflow routine files its output under that workflow; a mixed routine adds none", () => {
  const form = formFromShow(COMPILED);
  const added = { ...emptyTask("wf-scan-s0"), id: "s4", after: "s3" };
  expect(saved({ ...form, tasks: [...form.tasks, added] }).tasks.at(-1)).toEqual({ id: "s4", role: "wf-scan-s0", depends_on: ["s3"], workflow: "scan" });
  const mixed = formFromShow({ ...COMPILED, tasks: [COMPILED.tasks![0], { id: "x", role: "engineer" }] });
  const body = saved({ ...mixed, tasks: [...mixed.tasks, { ...emptyTask("engineer"), id: "y" }] });
  expect(body.tasks.map((t) => t.workflow ?? null)).toEqual(["scan", null, null]);
  expect(saved(emptyForm("engineer")).title).toBeUndefined();
});

// QA-1 (#518): an edit keeps the routine's own zone; only a new routine takes the machine's.
test("an edited routine keeps its stored time zone; a new routine takes the machine zone", () => {
  const edited = JSON.parse(routineFormToFile(formFromShow(COMPILED), "America/Los_Angeles")) as { timezone: string };
  expect(edited.timezone).toBe("America/New_York");
  const fresh = JSON.parse(routineFormToFile({ ...emptyForm("engineer"), id: "n", tasks: [{ ...emptyTask("engineer"), id: "a" }] }, "America/Los_Angeles")) as { timezone: string };
  expect(fresh.timezone).toBe("America/Los_Angeles");
  expect(formZone(formFromShow(COMPILED), "America/Los_Angeles")).toBe("America/New_York");
  expect(formZone(emptyForm("engineer"), "America/Los_Angeles")).toBe("America/Los_Angeles");
});

test("the routine sheet names the zone its times are in", () => {
  const out = html(<RoutineSheetView mode="edit" form={formFromShow(COMPILED)} roles={["wf-scan-s0"]} zone="America/New_York" preview={{ text: "30 8 * * 1-5", next: ["2026-11-30T13:30:00Z"] }} />);
  expect(text(out)).toContain(`Times in ${zoneLongName("America/New_York")}`);
  expect(text(out)).toContain("Mon 30 Nov, 08:30");
});

// QA-2 (#518): renaming a task keeps its own hidden dependencies and workflow.
test("renaming a task keeps its hidden dependencies and its workflow", () => {
  const body = saved(withTask(formFromShow(COMPILED), "s3", { id: "s3-final" }));
  expect(body.tasks.find((t) => t.id === "s3-final")).toEqual({ id: "s3-final", role: "wf-scan-s3", description: "Write the journal.", depends_on: ["s1", "s2"], workflow: "scan" });
});

// The sheet itself: an edit previews in the routine's zone and labels its times with it; a new
// routine uses the machine's. The label names the zone's offset on the first run, not today.
const SHEET_CTX = { call: async () => null, factory: "f1", onDone: () => undefined };
test("the sheet previews and labels times in the routine's zone for an edit, the machine's for a new routine", () => {
  expect(sheetPreviewArgv(formFromShow(COMPILED), "America/Los_Angeles")).toEqual(["routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/New_York"]);
  expect(sheetPreviewArgv({ ...emptyForm("engineer"), cron: " 0 9 * * * " }, "America/Los_Angeles")).toEqual(["routine", "preview", "--schedule", "0 9 * * *", "--timezone", "America/Los_Angeles"]);
  const edit = text(html(<RoutineSheet ctx={SHEET_CTX} mode="edit" initial={formFromShow(COMPILED)} roles={["wf-scan-s0"]} zone="America/Los_Angeles" onClose={() => undefined} />));
  expect(edit).toMatch(/Times in Eastern (Standard|Daylight) Time/);
  const fresh = text(html(<RoutineSheet ctx={SHEET_CTX} mode="new" initial={emptyForm("engineer")} roles={["engineer"]} zone="America/Los_Angeles" onClose={() => undefined} />));
  expect(fresh).toMatch(/Times in Pacific (Standard|Daylight) Time/);
});

test("the zone label names the offset of the first previewed run", () => {
  const at = (next: string) => text(html(<RoutineSheetView mode="edit" form={formFromShow(COMPILED)} roles={["wf-scan-s0"]} zone="America/New_York" preview={{ text: "30 8 * * 1-5", next: [next] }} />));
  expect(at("2027-07-12T12:30:00Z")).toContain("Times in Eastern Daylight Time");
  expect(at("2027-01-11T13:30:00Z")).toContain("Times in Eastern Standard Time");
});

// #528 QA round 1.
test("the sheet's preview request goes out with the routine's zone for an edit, the machine's for a new routine", async () => {
  const sent: unknown[] = [];
  const call = async (cmd: string, args: unknown) => { sent.push([cmd, args]); return { text: "x", next: [] }; };
  await loadRoutinePreview(call, "f1", formFromShow(COMPILED), "America/Los_Angeles");
  await loadRoutinePreview(call, "f1", emptyForm("engineer"), "America/Los_Angeles");
  expect(sent).toEqual([
    ["run_action", { id: "f1", argv: ["routine", "preview", "--schedule", "30 8 * * 1-5", "--timezone", "America/New_York"] }],
    ["run_action", { id: "f1", argv: ["routine", "preview", "--schedule", "0 9 * * *", "--timezone", "America/Los_Angeles"] }],
  ]);
});

test("a refused save shows the CLI's own message, which names the problem", () => {
  const refused = { error_code: "ROUTINE_INVALID", message: 'task s2: depends_on "s1" names no task of plan wf-scan', remediation: "Fix the routine file: id, schedule, tier, and tasks." };
  expect(toFieldError(refused)).toEqual({ field: "tasks", message: 'task s2: depends_on "s1" names no task of plan wf-scan' });
  expect(toFieldError({ error_code: "SCHEDULE_INVALID", message: 'cron "every day" has 2 fields, want 5', remediation: "Use a 5-field cron." })).toEqual({ field: "schedule", message: 'cron "every day" has 2 fields, want 5' });
  expect(toFieldError({ error_code: "ROUTINE_INVALID", message: "", remediation: "Fix the routine file." })).toEqual({ field: "tasks", message: "Fix the routine file." });
  expect(toFieldError({ error_code: "CONFIG_NOT_APPLIED", message: "config not applied", remediation: "Run efk apply." })).toEqual({ field: "form", message: "Run efk apply." });
});

test("the zone label is not shown next to a preview error", () => {
  const out = text(html(<RoutineSheetView mode="edit" form={formFromShow(COMPILED)} roles={["wf-scan-s0"]} zone="America/New_York" previewError="That schedule isn't valid." />));
  expect(out).toContain("That schedule isn't valid.");
  expect(out).not.toContain("Times in");
});
