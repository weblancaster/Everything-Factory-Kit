import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AppShell } from "@/components/shell/AppShell";
import { RoutinesView, RoutineSheetView, ROUTINES_COPY } from "./screens/Routines";
import { shellViews } from "./screens/LiveInbox";
import { FULL } from "./screens/overview.fixtures";
import { parseRoute, resolveRoute, routinesHash, switchHash } from "./routes";
import { approveArgv } from "./actions";
import {
  emptyForm, fmtWhen, onlyNonEmpty, formFromShow, lockScroll, parseRoutineError, presetCron, producerRoles, routineDecideArgv, routineFormToFile, zoneLongName,
  type RoutineRow,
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
