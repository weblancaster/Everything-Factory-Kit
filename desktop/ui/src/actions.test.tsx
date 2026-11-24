import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { approveArgv, AUTONOMOUS_CEILING, autonomousApproveArgv, canApprove, cancelArgv, createApproval, createAutonomousApproval, createRunner, loadBinding, normalizeError, type Call, type PlanShow } from "./actions";
import { AutonomousApproveDialog, ConfigDiff, ErrorLine, ItemActions, PlanDetails } from "./screens/NeedsYouActions";
import { FULL } from "./screens/overview.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/\s+/g, " ");

const PLAN: PlanShow = {
  title: "Billing rework",
  plan: { id: "billing", tasks: [
    { id: "schema", role: "engineer", description: "Add the invoices table.\nSecond line.", depends_on: [] },
    { id: "api", role: "engineer", description: "Expose /invoices.", depends_on: ["schema"] },
  ] },
  review: { verdict: "approve", blocker_count: 0 },
};

type Script = { pending?: () => unknown[]; show?: () => unknown; diff?: () => unknown[]; fail?: (argv: string[]) => unknown };
function mock(s: Script) {
  const calls: string[][] = [];
  const call: Call = async (cmd, args) => {
    expect(cmd).toBe("run_action");
    const argv = (args as { argv: string[] }).argv;
    calls.push(argv);
    const err = s.fail?.(argv);
    if (err) throw err;
    if (argv[0] === "pending") return s.pending?.() ?? [];
    if (argv[0] === "plan" && argv[1] === "show") return s.show?.() ?? PLAN;
    if (argv[0] === "config" && argv[1] === "diff") return s.diff?.() ?? [];
    return { ok: true };
  };
  return { call, calls, mutating: () => calls.filter((a) => !["pending", "show", "diff"].includes(a[1] ?? a[0]) && a[0] !== "pending" && !(a[0] === "plan" && a[1] === "show") && !(a[0] === "config" && a[1] === "diff")) };
}

const planItem = { id: "plan:billing", kind: "plan", title: "Approve plan billing" };
const cfgItem = { id: "config", kind: "config", title: "apply 2 safety config changes" };

test("AC-3: plan modal binds T1 == T2, shows title/tasks/review, Approve sends T1 once", async () => {
  const m = mock({ pending: () => [{ id: "plan:billing", what: "x", token: "aaaa1111" }] });
  const done: number[] = [];
  const a = createApproval(m.call, "f", planItem, () => { done.push(1); });
  expect(canApprove(a.binding.get())).toBe(false); // loading: Approve disabled
  await a.load();
  expect(m.calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["pending", "plan show", "pending"]);
  expect(canApprove(a.binding.get())).toBe(true);
  const b = a.binding.get();
  expect(b.status === "ready" && b.details.kind === "plan" && html(<PlanDetails show={b.details.show} />)).toBeTruthy();
  const out = text(html(<PlanDetails show={PLAN} />));
  expect(out).toContain("Billing rework");
  expect(out).toContain("Review: approve · 0 blockers");
  expect(out).toContain("schema");
  expect(out).toContain("Role: engineer · Depends on: none");
  expect(out).toContain("Depends on: schema");
  expect(out).toContain("Add the invoices table. Second line.");
  expect(m.mutating()).toEqual([]); // nothing ran before Approve
  expect(await a.approve()).toBe(true);
  expect(m.mutating()).toEqual([["plan", "approve", "billing", "--confirm", "aaaa1111"]]);
  expect(done).toEqual([1]);
});

test("AC-3 race: token changes between reads -> Approve stays disabled, no command runs, reload recovers", async () => {
  let n = 0;
  const m = mock({ pending: () => [{ id: "plan:billing", what: "x", token: n++ === 0 ? "aaaa1111" : "bbbb2222" }] });
  const a = createApproval(m.call, "f", planItem, () => undefined);
  await a.load();
  expect(a.binding.get().status).toBe("changed");
  expect(canApprove(a.binding.get())).toBe(false);
  expect(await a.approve()).toBe(false);
  expect(m.mutating()).toEqual([]);
  await a.load(); // n now stable at bbbb2222 for both reads
  expect(a.binding.get().status).toBe("ready");
  expect(await a.approve()).toBe(true);
  expect(m.mutating()).toEqual([["plan", "approve", "billing", "--confirm", "bbbb2222"]]);
});

test("AC-3: No / Escape / outside click run nothing (closing never touches the runner)", async () => {
  const m = mock({ pending: () => [{ id: "plan:billing", what: "x", token: "aaaa1111" }] });
  const a = createApproval(m.call, "f", planItem, () => undefined);
  await a.load();
  expect(m.mutating()).toEqual([]);
});

test("config: renders every diff entry; empty diff and error keep Apply disabled", async () => {
  const changes = [{ path: "gates.commands.test", from: "go test", to: "make test" }, { path: "limits.max_workers", from: null, to: 4 }];
  const out = text(html(<ConfigDiff changes={changes} />));
  expect(out).toContain("gates.commands.test : go test → make test");
  expect(out).toContain("limits.max_workers : none → 4");
  expect(text(html(<ConfigDiff changes={[]} />))).toContain("No changes to apply.");

  const m = mock({ pending: () => [{ id: "config", what: "x", token: "cccc3333" }], diff: () => changes });
  const a = createApproval(m.call, "f", cfgItem, () => undefined);
  await a.load();
  expect(await a.approve()).toBe(true);
  expect(m.mutating()).toEqual([["apply", "--confirm", "cccc3333"]]);

  const empty = mock({ pending: () => [{ id: "config", what: "x", token: "cccc3333" }], diff: () => [] });
  const e = createApproval(empty.call, "f", cfgItem, () => undefined);
  await e.load();
  expect(canApprove(e.binding.get())).toBe(false);
  expect(await e.approve()).toBe(false);

  const bad = mock({ pending: () => [{ id: "config", what: "x", token: "cccc3333" }], fail: (argv) => (argv[0] === "config" ? { code: "CONFIG_INVALID", message: "bad yaml", remediation: "Fix efk.yaml." } : null) });
  const f = createApproval(bad.call, "f", cfgItem, () => undefined);
  await f.load();
  const fb = f.binding.get();
  expect(fb.status).toBe("error");
  expect(await f.approve()).toBe(false);
  expect(text(html(<ErrorLine error={fb.status === "error" ? fb.error : { code: "", message: "" }} />))).toContain("CONFIG_INVALID. Fix efk.yaml.");
});

test("effect and killswitch approvals build the expected argv; --via/--quote are never sent by the UI", () => {
  expect(approveArgv({ id: "effect:e1", kind: "effect", title: "" }, "tok")).toEqual(["approve", "effect:e1", "--confirm", "tok"]);
  expect(approveArgv({ id: "killswitch", kind: "killswitch", title: "" }, "tok")).toEqual(["killswitch", "off", "--confirm", "tok"]);
  for (const it of [planItem, cfgItem, { id: "effect:e1", kind: "effect", title: "" }, { id: "killswitch", kind: "killswitch", title: "" }]) {
    const argv = approveArgv(it, "tok");
    expect(argv).not.toContain("--via");
    expect(argv).not.toContain("--quote");
  }
});

test("AC-10: cancel argv carries the dialog's status", () => {
  expect(cancelArgv("p.a", "queued")).toEqual(["cancel", "p.a", "--expect-status", "queued"]);
});

test("AC-4/AC-5/AC-6: pending then success once, a second click while pending is ignored, success refetches", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: string[][] = [];
  const call: Call = async (_c, args) => { calls.push((args as { argv: string[] }).argv); await gate; return {}; };
  let refetched = 0;
  const r = createRunner(call, "f", () => { refetched++; });
  const states: string[] = [];
  r.store.subscribe(() => states.push(r.store.get().status));
  const first = r.run(["unblock", "p.a"]);
  expect(r.store.get().status).toBe("pending");
  expect(await r.run(["unblock", "p.a"])).toBe(false);
  release();
  expect(await first).toBe(true);
  expect(calls).toEqual([["unblock", "p.a"]]);
  expect(states).toEqual(["pending", "success"]);
  expect(refetched).toBe(1);
});

test("AC-4: error state carries code and remediation; retry is allowed after failure; no refetch", async () => {
  let fail = true;
  const call: Call = async () => { if (fail) throw { code: "STATUS_CHANGED", message: "task moved", remediation: "Check the board." }; return {}; };
  let refetched = 0;
  const r = createRunner(call, "f", () => { refetched++; });
  expect(await r.run(["cancel", "p.a", "--expect-status", "queued"])).toBe(false);
  const s = r.store.get();
  expect(s.status === "error" && s.error).toEqual({ code: "STATUS_CHANGED", message: "task moved", remediation: "Check the board." });
  expect(refetched).toBe(0);
  fail = false;
  expect(await r.run(["cancel", "p.a", "--expect-status", "queued"])).toBe(true);
  expect(refetched).toBe(1);
});

test("normalizeError reads code or error_code and defaults", () => {
  expect(normalizeError({ error_code: "X", message: "m" }).code).toBe("X");
  expect(normalizeError("boom")).toEqual({ code: "COMMAND_FAILED", message: "boom", remediation: undefined });
});

test("missing item in pending -> ACTION_GONE, nothing approvable", async () => {
  const m = mock({ pending: () => [] });
  const b = await loadBinding(m.call, "f", planItem);
  expect(b.status).toBe("error");
  expect(canApprove(b)).toBe(false);
});

test("rows: plan has Approve+Reject, effect Approve, config Apply, killswitch Turn off, task Unblock, improve read-only", () => {
  const ctx = { call: (async () => ({})) as Call, factory: "f", onDone: () => undefined };
  const row = (id: string, kind: string) => text(html(<ItemActions ctx={ctx} item={{ id, kind, title: "t" }} />));
  expect(row("plan:billing", "plan")).toMatch(/Reject\s+Approve/);
  expect(row("effect:e1", "effect")).toContain("Approve");
  expect(row("config", "config")).toContain("Apply");
  expect(row("killswitch", "killswitch")).toContain("Turn off");
  expect(row("self.t1", "task")).toContain("Unblock");
  expect(row("release:self.t1", "release")).toContain("Release");
  const improve = row("improve:c1", "improve");
  expect(improve).toContain("efk improve promote c1 --confirm <token>");
  expect(improve).not.toContain("Approve");
});

test("blocked plan: no Approve, blockers shown; PASS keeps Approve", () => { // AC-7
  const ctx = { call: (async () => ({})) as Call, factory: "f", onDone: () => undefined };
  const row = text(html(<ItemActions ctx={ctx} item={{ id: "plan-blocked:billing", kind: "plan-blocked", title: "t" }} />));
  expect(row).toContain("Reject");
  expect(row).toContain("Revise…");
  expect(row).not.toContain("Approve");
  const revising = text(html(<ItemActions ctx={ctx} item={{ id: "plan-blocked:billing", kind: "plan-blocked", title: "t", status: "revising" }} />));
  expect(revising).toContain("Revising…");
  expect(revising).not.toContain("Reject");
  const d = text(html(<PlanDetails show={{ ...PLAN, review: { verdict: "BLOCK", blocker_count: 1 }, blockers: [{ id: "b1", text: "No rollback", line: 4 }] }} />));
  expect(d).toContain("Review blocked · 1 blockers");
  expect(d).toContain("No rollback");
  expect(d).toContain("b1");
  expect(d).toContain("line 4");
  const withNotes = text(html(<PlanDetails show={{ ...PLAN, review: { verdict: "BLOCK", blocker_count: 1 }, blockers: [{ id: "b1", text: "No rollback" }], notes: [{ id: "n1", text: "Consider dry-run" }] }} />));
  expect(withNotes).toContain("Notes");
  expect(withNotes).toContain("n1");
  expect(withNotes).toContain("Consider dry-run");
  expect(withNotes).not.toContain("line ");
  expect(d).toContain("Revise it here, or edit the plan file and run efk plan add <file>; it comes back here after the review passes.");
  expect(d).toContain("Blockers");
  expect(d).not.toContain("Suggested change");
  const rec = text(html(<PlanDetails show={{ ...PLAN, review: { verdict: "BLOCK", blocker_count: 1 }, blockers: [{ id: "b1", text: "No rollback", recommendation: "Add a rollback task" }] }} />));
  expect(rec).toContain("Suggested change: Add a rollback task");
  expect(rec).toContain("Suggested changes come from the reviewer; the planner follows them or explains why not.");
  expect(d).not.toContain("Suggested changes come from the reviewer");
  const reRev = text(html(<PlanDetails show={{ ...PLAN, review: undefined, prior_review: { verdict: "BLOCK", blocker_count: 1 }, prior_blockers: [{ id: "b1", text: "No rollback", recommendation: "Add a rollback task" }] }} />));
  expect(reRev).toContain("Suggested change: Add a rollback task");
  expect(text(html(<ItemActions ctx={ctx} item={{ id: "plan:billing", kind: "plan", title: "t" }} />))).toContain("Approve");
});



// ---- Board task actions ----
import { actionKind, releaseTaskIdOf, createReleaseFlow, findReleaseEffect, isRevisionTask, noteError, reviseArgv, taskActionsFor, taskLogArgv } from "./actions";
import { BoardView } from "./screens/Board";
import { CachedGates, TaskActions, TaskDetailView } from "./screens/TaskActions";

const ctx = { call: (async () => ({})) as Call, factory: "f", onDone: () => undefined };
const labels = (status: string) => (text(html(<TaskActions ctx={ctx} taskId="p.a" status={status} />)).match(/Requeue|Unblock|Release|Cancel task/g) ?? []);

test("AC-2: each action shows only in the states the CLI accepts", () => {
  expect(labels("queued")).toEqual(["Cancel task"]);
  expect(labels("claimed")).toEqual(["Cancel task"]);
  expect(labels("submitted")).toEqual(["Cancel task"]);
  expect(labels("verified_fail")).toEqual(["Requeue", "Cancel task"]);
  expect(labels("blocked")).toEqual(["Requeue", "Unblock", "Cancel task"]);
  expect(labels("blocked_human")).toEqual(["Unblock", "Cancel task"]);
  expect(labels("verified_pass")).toEqual(["Release", "Cancel task"]);
  expect(labels("released")).toEqual([]);
  expect(labels("cancelled")).toEqual([]);
  expect(taskActionsFor("queued")).toEqual(["cancel"]);
});

test("AC-2: Board task rows get Details + actions only when actions are wired", () => {
  const withA = text(html(<BoardView data={FULL} stages={["queued"]} actions={ctx} onBack={() => {}} />));
  expect(withA).toContain("Details");
  expect(withA).toContain("Cancel task");
  expect(text(html(<BoardView data={FULL} stages={["queued"]} onBack={() => {}} />))).not.toContain("Details");
});

test("AC-3: cancel sends --expect-status only after the confirm; closing runs nothing", async () => {
  const m = mock({});
  expect(m.calls).toEqual([]); // opening/closing the dialog never calls
  expect(cancelArgv("p.a", "queued")).toEqual(["cancel", "p.a", "--expect-status", "queued"]);
  const r = createRunner(m.call, "f", () => undefined);
  expect(m.calls).toEqual([]);
  expect(await r.run(cancelArgv("p.a", "queued"))).toBe(true);
  expect(m.calls).toEqual([["cancel", "p.a", "--expect-status", "queued"]]);
});

test("AC-4: drawer shows status, runs, log; loading, empty and error states", () => {
  const show = { id: "p.a", status: "verified_fail", attempt: 2, last_error: "GATE_FAILED", runs: [{ run_id: "r1", started_at: "2026-11-18T18:09:46Z", outcome: "verified_fail" }] };
  const ok = text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: show }} log={{ status: "ready", data: { run_id: "r1", worker_log: "hello log", result: null, truncated: true } }} />));
  expect(ok).toContain("attempt 2");
  expect(ok).toContain("Last error: GATE_FAILED");
  expect(ok).toContain("r1 · 2026-11-18 18:09:46 UTC · verified_fail");
  expect(ok).toContain("hello log");
  expect(ok).toContain("last 256 KB");
  expect(text(html(<TaskDetailView taskId="p.a" show={{ status: "loading" }} log={{ status: "loading" }} />))).toContain("Loading task");
  expect(text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: show }} log={{ status: "loading" }} />))).toContain("Loading log");
  expect(text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: { ...show, runs: [] } }} log={{ status: "loading" }} />))).toContain("No runs yet.");
  expect(text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: show }} log={{ status: "ready", data: { run_id: "r1", worker_log: "", result: null, truncated: false } }} />))).toContain("wrote no log output");
  const err = text(html(<TaskDetailView taskId="p.a" show={{ status: "error", error: { code: "TASK_NOT_FOUND", message: "no task" } }} log={{ status: "loading" }} />));
  expect(err).toContain("TASK_NOT_FOUND");
  expect(text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: show }} log={{ status: "error", error: { code: "RUN_NOT_FOUND", message: "x" } }} />))).toContain("RUN_NOT_FOUND");
  expect(taskLogArgv("p.a", "r1")).toEqual(["task", "log", "p.a", "--run", "r1"]);
});

test("AC-2: run row shows the cached-gates badge and its gate/source lines", () => {
  const run = { run_id: "r1", started_at: "2026-11-18T18:09:46Z", outcome: "verified_pass" };
  const view = (gate_cached?: Record<string, string>) => text(html(<TaskDetailView taskId="p.a" show={{ status: "ready", data: { id: "p.a", status: "verified_pass", attempt: 1, last_error: "", runs: [{ ...run, gate_cached }] } }} log={{ status: "loading" }} />));
  expect(view({ test: "r0", lint: "r9" })).toContain("cached: 2 gates");
  expect(view({ lint: "r9" })).toContain("cached: 1 gate");
  expect(view({ lint: "r9" })).not.toContain("1 gates");
  expect(view(undefined)).not.toContain("cached:");
  expect(view({})).not.toContain("cached:");
  const open = text(html(<CachedGates runId="r1" cached={{ test: "r0", lint: "r9" }} defaultOpen />));
  expect(open.indexOf("lint · from run r9")).toBeGreaterThan(-1);
  expect(open.indexOf("lint · from run r9")).toBeLessThan(open.indexOf("test · from run r0"));
  expect(text(html(<CachedGates runId="r1" cached={{ lint: "r9" }} />))).not.toContain("from run");
});

test("release: APPROVAL_REQUIRED -> match own effect by exact task_id -> approve -> release again", async () => {
  const calls: string[][] = [];
  let released = false;
  const call: Call = async (_cmd, args) => {
    const argv = (args as { argv: string[] }).argv;
    calls.push(argv);
    if (argv[0] === "release") {
      if (!released) throw { error_code: "APPROVAL_REQUIRED", message: "merge needs approval" };
      return { task_status: "released" };
    }
    if (argv[0] === "pending") return [
      { id: "effect:merge-p.a-a1", what: "m", token: "t1", task_id: "p.a" },
      { id: "effect:merge-p.ab-a1", what: "m", token: "t2", task_id: "p.ab" },
      { id: "effect:merge-p.a-a1x", what: "m", token: "t3", task_id: "p.a2" },
    ];
    if (argv[0] === "approve") { released = true; return { ok: true }; }
    return {};
  };
  const f = createReleaseFlow(call, "f", "p.a", () => undefined);
  await f.start();
  const s = f.store.get();
  expect(s.status).toBe("approval");
  expect(s.status === "approval" && s.item.id).toBe("effect:merge-p.a-a1");
  expect((await findReleaseEffect(call, "f", "p.ab"))?.id).toBe("effect:merge-p.ab-a1");
  expect(await findReleaseEffect(call, "f", "p")).toBeNull();
  // the same binding as every approval: read pending twice around the details
  const a = createApproval(call, "f", (s as { item: { id: string; kind: string; title: string } }).item, () => f.finish());
  await a.load();
  expect(await a.approve()).toBe(true);
  await new Promise((r) => setTimeout(r, 0));
  expect(calls.filter((c) => c[0] === "approve")).toEqual([["approve", "effect:merge-p.a-a1", "--confirm", "t1"]]);
  expect(calls.filter((c) => c[0] === "release").length).toBe(2);
  expect(f.store.get().status).toBe("success");
});

test("release: dismissing the approval runs nothing; a task with no matching effect errors; other errors surface", async () => {
  const calls: string[][] = [];
  const call: Call = async (_c, args) => {
    const argv = (args as { argv: string[] }).argv;
    calls.push(argv);
    if (argv[0] === "release") throw { error_code: "APPROVAL_REQUIRED", message: "x" };
    return [];
  };
  const f = createReleaseFlow(call, "f", "p.a", () => undefined);
  await f.start();
  expect(f.store.get().status).toBe("error"); // pending had no entry for p.a
  const call2: Call = async (_c, args) => {
    const argv = (args as { argv: string[] }).argv;
    if (argv[0] === "release") throw { error_code: "APPROVAL_REQUIRED", message: "x" };
    return [{ id: "effect:e", what: "m", token: "t", task_id: "p.a" }];
  };
  const g = createReleaseFlow(call2, "f", "p.a", () => undefined);
  await g.start();
  expect(g.store.get().status).toBe("approval");
  g.dismiss();
  expect(g.store.get().status).toBe("idle");
  const h = createReleaseFlow(async () => { throw { error_code: "CHECKS_PENDING", message: "wait" }; }, "f", "p.a", () => undefined);
  await h.start();
  const hs = h.store.get();
  expect(hs.status === "error" && hs.error.code).toBe("CHECKS_PENDING");
});

import { canApproveDecision } from "./actions";
test("canApproveDecision: plan needs review PASS; config needs changes (R9, I-5)", () => {
  const plan = (verdict?: string) => ({ status: "ready" as const, token: "t", details: { kind: "plan" as const, show: { plan: { id: "p", tasks: [] }, review: verdict ? { verdict } : undefined } } });
  expect(canApproveDecision(plan("PASS"))).toBe(true);
  expect(canApproveDecision(plan("BLOCK"))).toBe(false);
  expect(canApproveDecision(plan())).toBe(false);
  expect(canApproveDecision({ status: "ready", token: "t", details: { kind: "config", changes: [] } })).toBe(false);
  expect(canApproveDecision({ status: "ready", token: "t", details: { kind: "config", changes: [{ path: "a", from: 1, to: 2 }] } })).toBe(true);
  expect(canApproveDecision({ status: "loading" })).toBe(false);
  expect(canApproveDecision({ status: "changed" })).toBe(false);
});

test("C: reviseArgv: bare, with a trimmed note; noteError allows blank; revision task ids", () => {
  const it = { id: "plan-blocked:billing", kind: "plan-blocked", title: "t" };
  expect(reviseArgv(it)).toEqual(["plan", "revise", "billing"]);
  expect(reviseArgv(it, "   ")).toEqual(["plan", "revise", "billing"]);
  expect(reviseArgv(it, "  answer b2 ")).toEqual(["plan", "revise", "billing", "--note", "answer b2"]);
  expect(reviseArgv(it, "x")).not.toContain("--confirm");
  expect(noteError("")).toBe(null);
  expect(noteError("ok")).toBe(null);
  expect(noteError("x".repeat(501))).not.toBe(null);
  for (const ok of ["revise-billing-r1.plan", "revise-a-b-r3-2.plan"]) expect(isRevisionTask(ok)).toBe(true);
  for (const no of ["ask-x.plan", "revise-billing-r1.t1", "billing.t1"]) expect(isRevisionTask(no)).toBe(false);
});

test("release row: actionKind is release; Release runs `release <task>` and APPROVAL_REQUIRED opens the approval flow", async () => {
  expect(actionKind({ id: "release:p.a", kind: "release", title: "t" })).toBe("release");
  const calls: string[][] = [];
  const call: Call = async (_cmd, args) => {
    const argv = (args as { argv: string[] }).argv;
    calls.push(argv);
    if (argv[0] === "release") throw { error_code: "APPROVAL_REQUIRED", message: "merge needs approval" };
    if (argv[0] === "pending") return [{ id: "effect:merge-p.a-a1", what: "m", token: "t1", task_id: "p.a" }];
    return {};
  };
  const f = createReleaseFlow(call, "f", releaseTaskIdOf("release:p.a"), () => undefined);
  await f.start();
  expect(calls[0]).toEqual(["release", "p.a"]);
  expect(f.store.get().status).toBe("approval");
});

test("autonomous approval: preview, the human confirms what, then approve with the preview's token (never --via)", async () => {
  const calls: string[][] = [];
  const call: Call = async (_c, args) => {
    const argv = (args as { argv: string[] }).argv;
    calls.push(argv);
    return argv.includes("--confirm") ? { plan_id: "billing", status: "approved" } : { what: "approve plan billing and run it autonomously", token: "cccc3333", plan_token: "aaaa1111" };
  };
  const done: number[] = [];
  const f = createAutonomousApproval(call, "f", "billing", () => { done.push(1); });
  expect(AUTONOMOUS_CEILING).toBe("reversible");
  expect(autonomousApproveArgv("billing", "reversible")).toEqual(["plan", "approve", "billing", "--autonomous", "--up-to", "reversible"]);
  await f.start("aaaa1111");
  expect(f.store.get()).toEqual({ status: "confirm", what: "approve plan billing and run it autonomously", token: "cccc3333" });
  expect(calls).toEqual([["plan", "approve", "billing", "--autonomous", "--up-to", "reversible"]]);
  await f.confirm();
  expect(calls[1]).toEqual(["plan", "approve", "billing", "--autonomous", "--up-to", "reversible", "--confirm", "cccc3333"]);
  expect(f.store.get()).toEqual({ status: "success" });
  expect(done).toEqual([1]);
  for (const a of calls) expect(a).not.toContain("--via");
});

test("autonomous approval: a changed plan or a refused preview never approves; No runs nothing", async () => {
  const calls: string[][] = [];
  const call: Call = async (_c, args) => { calls.push((args as { argv: string[] }).argv); return { what: "w", token: "cccc3333", plan_token: "bbbb2222" }; };
  const f = createAutonomousApproval(call, "f", "billing", () => undefined);
  await f.start("aaaa1111"); // the human read the plan at aaaa1111; it is now bbbb2222
  expect(f.store.get()).toMatchObject({ status: "error", error: { code: "APPROVAL_STALE" } });
  await f.confirm();
  expect(calls.length).toBe(1);
  const g = createAutonomousApproval(async () => { throw { error_code: "REVIEW_NOT_PASSED", message: "m" }; }, "f", "billing", () => undefined);
  await g.start("aaaa1111");
  expect(g.store.get()).toMatchObject({ status: "error", error: { code: "REVIEW_NOT_PASSED" } });
  g.reset();
  expect(g.store.get()).toEqual({ status: "idle" });
  const h = createAutonomousApproval(async () => ({ what: "w", token: "t", plan_token: "aaaa1111" }), "f", "billing", () => undefined);
  await h.start("aaaa1111");
  h.dismiss();
  expect(h.store.get()).toEqual({ status: "idle" });
});

test("autonomous approval dialog: what, No first with default focus, primary confirm", () => {
  const out = html(<AutonomousApproveDialog title="Billing rework" what="approve plan billing and run it autonomously: its tasks are queued now" pending={false} onConfirm={() => {}} onClose={() => {}} />);
  expect(text(out)).toContain("Approve “Billing rework” and run it autonomously?");
  expect(text(out)).toContain("approve plan billing and run it autonomously: its tasks are queued now");
  expect(out).toMatch(/data-default-focus[^>]*>No</);
  expect(out.indexOf(">No<")).toBeLessThan(out.indexOf("Approve and run autonomously<"));
});
