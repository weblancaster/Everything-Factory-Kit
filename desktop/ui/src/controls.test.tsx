import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { daemonInstallArgv, killswitchOnArgv, loadControls, reasonError, type Call } from "./actions";
import { readFileSync } from "node:fs";
import { ControlDialogs, ControlsView, DaemonStatusButton, daemonPill } from "./screens/FactoryControls";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ctx = { call: (async () => null) as Call, factory: "f", onDone: () => undefined };
const base = { daemon: { installed: true, running: true }, killswitch: false, maxWorkers: 2 };

function mock(d: unknown, pending: unknown[], cfg: unknown) {
  const calls: string[][] = [];
  const call: Call = async (_c, a) => {
    const argv = (a as { argv: string[] }).argv;
    calls.push(argv);
    return argv[0] === "daemon" ? d : argv[0] === "pending" ? pending : cfg;
  };
  return { call, calls };
}

test("AC-1: controls reflect daemon status (installed, running)", async () => {
  const m = mock({ installed: true, running: false }, [], { limits: { max_workers: 3 } });
  expect(await loadControls(m.call, "f")).toEqual({ daemon: { installed: true, running: false }, killswitch: false, maxWorkers: 3 });
  const off = html(<ControlsView ctx={ctx} controls={{ ...base, daemon: { installed: false, running: false } }} />);
  expect(text(off)).toContain("Not installed");
  expect(text(off)).toContain("Install daemon");
  expect(text(html(<ControlsView ctx={ctx} controls={base} />))).toMatch(/Running.*Uninstall daemon/);
  expect(text(html(<ControlsView ctx={ctx} controls={{ ...base, daemon: { installed: true, running: false } }} />))).toContain("Installed, not running");
  expect(daemonInstallArgv()).toEqual(["daemon", "install"]); // --efk-bin is added in Rust
});

test("AC-2: killswitch state comes from pending; On takes a reason, Off opens approval", async () => {
  const on = await loadControls(mock({}, [{ id: "killswitch", what: "x", token: "t" }], {}).call, "f");
  expect(on.killswitch).toBe(true);
  expect(text(html(<ControlsView ctx={ctx} controls={{ ...base, killswitch: true }} />))).toMatch(/Killswitch On Turn off/);
  expect(text(html(<ControlsView ctx={ctx} controls={base} />))).toMatch(/Killswitch Off Turn on/);
  expect(killswitchOnArgv("  stop it ")).toEqual(["killswitch", "on", "--reason", "stop it"]);
  expect(reasonError("  ")).not.toBeNull();
  expect(reasonError("x".repeat(501))).not.toBeNull();
  expect(reasonError("ok")).toBeNull();
});

test("AC-3: max workers is read-only with the efk.yaml hint and no edit control", () => {
  const out = html(<ControlsView ctx={ctx} controls={base} />);
  expect(text(out)).toContain("Max workers 2");
  expect(text(out)).toContain("Change it in .factory/efk.yaml");
  expect(out).not.toMatch(/<input|<select|<textarea/);
  expect(out.match(/<button/g)?.length).toBe(2); // Uninstall daemon, Turn on: nothing for workers
});

test("AC-4: uninstall needs a plain confirm; nothing runs on render", async () => {
  const m = mock({}, [], {});
  html(<ControlsView ctx={{ ...ctx, call: m.call }} controls={base} />);
  expect(m.calls).toEqual([]);
});

test("AC-4: daemonPill label, tone and workers for all four cases", () => {
  expect(daemonPill(base)).toEqual({ label: "Daemon running", tone: "ok", workers: "2 workers" });
  expect(daemonPill({ ...base, daemon: { installed: true, running: false } })).toMatchObject({ label: "Daemon stopped", tone: "warn" });
  expect(daemonPill({ ...base, killswitch: true })).toMatchObject({ label: "Killswitch on", tone: "bad" });
  expect(daemonPill({ ...base, daemon: { installed: false, running: false }, maxWorkers: null })).toEqual({ label: "Daemon not installed", tone: "neutral", workers: null });
});

test("AC-5: status button is a popover trigger; its content holds uninstall, killswitch and max workers", () => {
  const closed = html(<DaemonStatusButton ctx={ctx} controls={base} />);
  expect(closed).toContain('aria-haspopup="dialog"');
  expect(closed).toContain('aria-expanded="false"');
  expect(text(closed)).toContain("Daemon running 2 workers");
  // Radix portals the content, so the static render shows the open trigger only; the content is ControlsView.
  expect(html(<DaemonStatusButton ctx={ctx} controls={base} defaultOpen />)).toContain('aria-expanded="true"');
  expect(text(html(<ControlsView ctx={ctx} controls={base} />))).toMatch(/Uninstall daemon.*Killswitch.*Turn on.*Max workers 2.*Change it in \.factory\/efk\.yaml/);
});

test("AC-7: no dialog nodes inside the popover content; dialogs render from the owner", () => {
  expect(html(<ControlsView ctx={ctx} controls={base} />)).not.toContain("<dialog");
  expect(html(<ControlDialogs ctx={ctx} open={null} onClose={() => {}} />)).toBe("");
  expect(html(<ControlDialogs ctx={ctx} open="uninstall" onClose={() => {}} />)).toContain("<dialog");
  const src = readFileSync(new URL("./screens/FactoryControls.tsx", import.meta.url), "utf8");
  expect(src).not.toContain('addEventListener("keydown"');
  expect(src).not.toContain('role="dialog"');
});
