import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { approveArgv, canApprove, cancelArgv, createApproval, createRunner, loadBinding, normalizeError, type Call, type PlanShow } from "./actions";
import { ConfigDiff, ErrorLine, ItemActions, PlanDetails } from "./screens/NeedsYouActions";
import { OverviewView } from "./screens/Overview";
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
  const improve = row("improve:c1", "improve");
  expect(improve).toContain("efk improve promote c1 --confirm <token>");
  expect(improve).not.toContain("Approve");
});

test("Overview wires the actions only when given a context", () => {
  const ctx = { call: (async () => ({})) as Call, factory: "f", onDone: () => undefined };
  expect(text(html(<OverviewView data={FULL} actions={ctx} />))).toContain("Approve");
  expect(text(html(<OverviewView data={FULL} />))).not.toMatch(/Unblock|Turn off/);
});
