import { expect, test } from "bun:test";
import { gateNamesFrom, gateRows, gateSummary, parseGateLog } from "./gates";
import { gateHeadline } from "./screens/task/GateResults";

const RECEIPT = "== gate build\nok\n== gate lint\ncached (source run r-1)\n== gate test\n--- FAIL: TestX\nFAIL\n";
const LIVE = "== gate build\nok\n== gate lint\ncached (source run r-1)\n== gate test\nrunning tests…\n";

test("parseGateLog splits at each '== gate <name>' header; other lines are output", () => {
  const p = parseGateLog(LIVE + "== gate lint: exit 0\n");
  expect(p.order).toEqual(["build", "lint", "test"]);
  expect(p.sections).toEqual({ build: "ok", lint: "cached (source run r-1)", test: "running tests…\n== gate lint: exit 0" });
  const cut = parseGateLog("tail of an earlier gate\n== gate e2e\nE2E OK\n");
  expect(cut.order).toEqual(["e2e"]);
  expect(cut.sections.e2e).toBe("E2E OK");
});

test("done: codes decide passed/failed/cached; configured but unrecorded is skipped", () => {
  const rows = gateRows({ phase: "done", configured: ["build", "docs-check", "lint", "test"], codes: { build: 0, lint: 0, test: 1 }, cached: { lint: "r-1" }, log: RECEIPT });
  expect(rows.map((r) => [r.name, r.state, r.code])).toEqual([["build", "passed", 0], ["docs-check", "skipped", null], ["lint", "cached", 0], ["test", "failed", 1]]);
  expect(rows[3].output).toBe("--- FAIL: TestX\nFAIL");
  expect(rows[2].cachedFrom).toBe("r-1");
});

test("live: states come from gate_live, never from the output", () => {
  const live = { current: "test", codes: { build: 0, lint: 0 } };
  const rows = gateRows({ phase: "live", configured: ["build", "e2e", "lint", "test"], log: LIVE + "== gate zzz\nfake header\n", live });
  expect(rows.map((r) => [r.name, r.state])).toEqual([["build", "passed"], ["e2e", "waiting"], ["lint", "cached"], ["test", "running"]]);
  expect(gateSummary(rows)).toEqual({ total: 4, finished: 2, failed: [], running: "test" });
  // Before verify writes its state (or with an older efk), every gate waits.
  expect(gateRows({ phase: "live", configured: ["a", "b"], log: "== gate a\nx\n" }).map((r) => r.state)).toEqual(["waiting", "waiting"]);
});

test("none: every gate is unknown; a timed-out gate (-1) is failed", () => {
  expect(gateRows({ phase: "none", configured: ["a"] }).map((r) => r.state)).toEqual(["unknown"]);
  const t = gateRows({ phase: "done", configured: [], codes: { slow: -1 } });
  expect(t[0]).toEqual({ name: "slow", state: "failed", code: -1, output: "", cachedFrom: null });
  expect(gateSummary(t).failed).toEqual(["slow"]);
});

test("gateNamesFrom reads gates.commands.<name> keys from config show --sources, sorted", () => {
  const rows = [
    { key: "gates.cache", value: "off", source: "default" },
    { key: "gates.commands.test", value: "make test", source: "applied" },
    { key: "gates.commands.docs.check", value: "make docs", source: "applied" },
    { key: "limits.max_workers", value: "4", source: "file" },
  ];
  expect(gateNamesFrom(rows)).toEqual(["docs.check", "test"]);
  expect(gateNamesFrom(null)).toEqual([]);
});

test("the headline counts the gates that ran and says how many were skipped", () => {
  const rows = gateRows({ phase: "done", configured: ["build", "docs-check", "lint", "test"], codes: { build: 0, lint: 0, test: 1 }, log: RECEIPT });
  expect(gateHeadline(rows)).toBe("1 of 3 failed: test · 1 skipped");
  expect(gateHeadline(gateRows({ phase: "done", configured: ["build", "lint"], codes: { build: 0 } }))).toBe("1 gate passed · 1 skipped");
  expect(gateHeadline(gateRows({ phase: "done", configured: ["build", "lint"], codes: {} }))).toBe("2 skipped");
});
