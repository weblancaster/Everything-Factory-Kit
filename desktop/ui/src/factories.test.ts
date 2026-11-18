import { expect, test } from "bun:test";
import { FailureStreak } from "./overview";
import { factoriesQueryOptions, getFactories, listOverviewOptions, toRowModel, type FactoryRow } from "./factories";
import { FULL } from "./screens/overview.fixtures";

const row = (extra: Partial<FactoryRow> = {}): FactoryRow => ({ id: "a", name: "Alpha", root: "/r/a", valid: true, missing: false, ...extra });

test("list overview queries poll every 15 s, pause when hidden, share the overview key", () => {
  const o = listOverviewOptions("a", new FailureStreak());
  expect(o.refetchInterval).toBe(15000);
  expect(o.refetchIntervalInBackground).toBe(false);
  expect(o.queryKey).toEqual(["overview", "a"]);
  const f = factoriesQueryOptions();
  expect(f.refetchInterval).toBe(15000);
  expect(f.refetchIntervalInBackground).toBe(false);
  expect(f.queryKey).toEqual(["factories"]);
});

test("getFactories parses rows and maps errors", async () => {
  const rows = await getFactories(async () => ({ factories: [row(), { nope: 1 }], factories_path: "/x" }));
  expect(rows.map((r) => r.id)).toEqual(["a"]);
  await expect(getFactories(async () => { throw { code: "NOT_INSTALLED", message: "m" }; })).rejects.toEqual({ code: "NOT_INSTALLED", message: "m" });
  await expect(getFactories(async () => ({}))).rejects.toMatchObject({ code: "PARSE_FAILED" });
});

test("counts come straight from the payload (in_flight, needs_you.count, released_window)", () => {
  const m = toRowModel(row(), { data: FULL, failures: 0 });
  expect(m.kind).toBe("ok");
  expect(m.inFlight).toBe(FULL.metrics.in_flight);
  expect(m.needsYou).toBe(FULL.off_path.find((b) => b.id === "needs_you")!.count);
  expect(m.released).toBe(FULL.metrics.released_window);
});

test("every row kind and daemon state", () => {
  expect(toRowModel(row({ missing: true, valid: false }), { failures: 0 }).kind).toBe("missing");
  expect(toRowModel(row({ valid: false }), { failures: 0 }).kind).toBe("invalid");
  expect(toRowModel(row(), { failures: 0 })).toMatchObject({ kind: "loading", daemon: "checking" });
  expect(toRowModel(row(), { error: { code: "X", message: "" }, failures: 1 })).toMatchObject({ kind: "error", daemon: "unknown", errorCode: "X" });
  expect(toRowModel(row(), { data: FULL, error: { code: "X", message: "" }, failures: 1 }).kind).toBe("ok");
  expect(toRowModel(row(), { data: FULL, error: { code: "X", message: "" }, failures: 2 })).toMatchObject({ kind: "stale", errorCode: "X" });
  expect(toRowModel(row({ running: true }), { failures: 0 }).daemon).toBe("running");
  expect(toRowModel(row(), { data: { ...FULL, daemon: { installed: true, label: "l" } }, failures: 0 }).daemon).toBe("installed");
  expect(toRowModel(row(), { data: { ...FULL, daemon: { installed: false, label: "" } }, failures: 0 }).daemon).toBe("not_installed");
  expect(toRowModel(row({ name: "" }), { failures: 0 }).name).toBe("a");
});
