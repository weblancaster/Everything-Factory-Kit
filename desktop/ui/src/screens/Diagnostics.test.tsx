import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { DiagnosticsPanel, diagnosticsArgv, parseDiagnostics, type Diagnostics } from "./Diagnostics";
import { runAction } from "@/actions";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ok = (id: string) => ({ id, status: "ok", detail: `${id} fine`, fix: "" });
const ALL_OK: Diagnostics = { status: "ok", checks: ["config", "eventlog", "snapshot", "daemon", "killswitch", "claims", "harnesses", "gh", "disk", "env"].map(ok) };
const MIXED: Diagnostics = { status: "fail", checks: [ok("config"), { id: "daemon", status: "warn", detail: "not installed", fix: "efk daemon install" }, { id: "gh", status: "fail", detail: "not logged in", fix: "gh auth login" }] };

test("AC-5: calls diagnostics via the runner, once per mount/recheck", async () => {
  const calls: unknown[][] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => { calls.push([cmd, args]); return ALL_OK; };
  expect(diagnosticsArgv()).toEqual(["diagnostics"]);
  parseDiagnostics(await runAction(call, "f1", diagnosticsArgv()));
  parseDiagnostics(await runAction(call, "f1", diagnosticsArgv()));
  expect(calls).toEqual([["run_action", { id: "f1", argv: ["diagnostics"] }], ["run_action", { id: "f1", argv: ["diagnostics"] }]]);
  expect(() => parseDiagnostics({})).toThrow();
});

test("AC-5: loading", () => {
  const out = html(<DiagnosticsPanel state={{ phase: "loading" }} />);
  expect(text(out)).toContain("Checking…");
  expect(out).toContain("disabled");
});

test("AC-5: error with Recheck", () => {
  const out = text(html(<DiagnosticsPanel state={{ phase: "error", message: "boom" }} onRecheck={() => {}} />));
  expect(out).toContain("Could not run diagnostics: boom");
  expect(out).toContain("Recheck");
});

test("AC-5: all ok uses the payload count", () => {
  const out = text(html(<DiagnosticsPanel state={{ phase: "done", data: ALL_OK }} />));
  expect(out).toContain("All 10 checks ok");
  expect(out).not.toContain("efk daemon install");
});

test("AC-5: mixed shows fixes for warn/fail only", () => {
  const out = html(<DiagnosticsPanel state={{ phase: "done", data: MIXED }} />);
  const t = text(out);
  expect(t).toContain("efk daemon install");
  expect(t).toContain("gh auth login");
  expect(t).toContain("Failed");
  expect(t).not.toContain("All 3 checks ok");
  expect(out.match(/data-check=/g)?.length).toBe(3);
});
