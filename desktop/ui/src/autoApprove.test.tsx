import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { autoApproveArgv, autoApproveVisible, createAutoApproveFlow, defaultCeiling, type AutoApprovePreview, type Call } from "./actions";
import { AutoApproveView } from "./screens/AutoApprove";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const P = (o: Partial<AutoApprovePreview> = {}): AutoApprovePreview => ({ task_id: "t1", enabled: false, ceiling: "reversible", closed: false, what: "Auto-approve t1 up to irreversible", token: "tok1", self_approve_applied: { reversible: true, irreversible: false, financial: false }, ...o });
const noop = () => {};
const view = (preview: AutoApprovePreview, current: Parameters<typeof AutoApproveView>[0]["current"], state: Parameters<typeof AutoApproveView>[0]["state"] = { status: "idle" }) =>
  html(<AutoApproveView preview={preview} current={current} state={state} ceiling="irreversible" onCeiling={noop} onToggle={noop} onConfirm={noop} onCancel={noop} />);

test("visibility and default ceiling come from self_approve_applied", () => {
  expect(autoApproveVisible(P())).toBe(true);
  expect(autoApproveVisible(P({ self_approve_applied: { reversible: true, irreversible: true, financial: true } }))).toBe(false);
  expect(defaultCeiling(P())).toBe("irreversible");
  expect(defaultCeiling(P({ self_approve_applied: {} }))).toBe("reversible");
});

test("argv: preview has no --confirm and never --via/--quote; off carries no --up-to", () => {
  expect(autoApproveArgv("t1", true, "irreversible")).toEqual(["task", "auto-approve", "t1", "on", "--up-to", "irreversible"]);
  expect(autoApproveArgv("t1", true, "irreversible", "tok")).toEqual(["task", "auto-approve", "t1", "on", "--up-to", "irreversible", "--confirm", "tok"]);
  expect(autoApproveArgv("t1", false, "reversible", "tok")).toEqual(["task", "auto-approve", "t1", "off", "--confirm", "tok"]);
});

test("states: off, on with ceiling, forced-false, closed disabled", () => {
  expect(text(view(P(), { enabled: false }))).toContain("Off: every effect");
  expect(text(view(P(), { enabled: true, ceiling: "irreversible" }))).toContain("up to irreversible");
  expect(text(view(P({ kinds_forced_false: ["financial"] }), undefined))).toContain("Always needs you: financial.");
  const closed = view(P({ closed: true, token: null }), { enabled: true, ceiling: "reversible", closed: true });
  expect(text(closed)).toContain("Task is closed.");
  expect(closed).toContain("disabled");
});

test("flow: preview then confirm with the returned token", async () => {
  const calls: string[][] = [];
  const call: Call = async (_c, a) => { const argv = (a as { argv: string[] }).argv; calls.push(argv); return argv.includes("--confirm") ? { ok: true } : P(); };
  let done = 0;
  const f = createAutoApproveFlow(call, "f", "t1", () => { done++; });
  await f.preview(true, "irreversible");
  expect(f.store.get()).toMatchObject({ status: "confirm", token: "tok1", what: "Auto-approve t1 up to irreversible" });
  expect(await f.confirm()).toBe(true);
  expect(calls[1]).toEqual(["task", "auto-approve", "t1", "on", "--up-to", "irreversible", "--confirm", "tok1"]);
  expect(done).toBe(1);
});

test("flow: stale token re-previews; error keeps remediation; closed preview errors", async () => {
  let n = 0;
  const call: Call = async (_c, a) => {
    const argv = (a as { argv: string[] }).argv;
    if (argv.includes("--confirm")) throw { code: "APPROVAL_STALE", message: "changed", remediation: "re-run" };
    return P({ token: `tok${++n}` });
  };
  const f = createAutoApproveFlow(call, "f", "t1", noop);
  await f.preview(true, "reversible");
  expect(await f.confirm()).toBe(false);
  expect(f.store.get()).toMatchObject({ status: "confirm", token: "tok2", notice: expect.stringContaining("out of date") });
  const g = createAutoApproveFlow(async () => P({ closed: true, token: null }), "f", "t1", noop);
  await g.preview(true, "reversible");
  expect(g.store.get()).toMatchObject({ status: "error", error: { code: "TASK_CLOSED" } });
});
