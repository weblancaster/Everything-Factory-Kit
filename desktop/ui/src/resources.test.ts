import { expect, test } from "bun:test";
import { formatBytes, formatCpu, formatProcesses, resourceRows, type ResourceRow } from "./resources";
import type { OverviewResources } from "./overview";

test("AC-8: CPU share, bytes and process counts", () => {
  expect(formatCpu(0)).toBe("0%");
  expect(formatCpu(0.4)).toBe("<1%");
  expect(formatCpu(2.5)).toBe("3%");
  expect(formatCpu(1)).toBe("1%");
  expect(formatCpu(99.6)).toBe("100%");
  expect(formatBytes(431996928)).toBe("412 MB");
  expect(formatBytes(1861306100)).toBe("1.7 GB");
  expect(formatBytes(1073322394)).toBe("1.0 GB"); // 1023.6 MiB rounds before the unit is picked
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1023)).toBe("1023 B");
  expect(formatBytes(1024)).toBe("1.0 KB");
  expect(formatBytes(10189)).toBe("10 KB"); // 9.95 KiB rounds to 10.0: shown as an integer
  expect(formatBytes(1023 * 1024 ** 2)).toBe("1023 MB");
  expect(formatBytes(5 * 1024 ** 5)).toBe("5120 TB");
  expect(formatProcesses(1)).toBe("1 process");
  expect(formatProcesses(7)).toBe("7 processes");
});

const fresh: OverviewResources = { sampled_at: "2026-11-26T19:50:00Z", cpu_pct: 3.4, mem_bytes: 431996928, processes: 7, workspaces_bytes: 1861306100, workspaces_sampled_at: "2026-11-26T19:49:30Z" };
const NOW = Date.parse("2026-11-26T19:50:05Z");
const pick = (rows: ResourceRow[]) => rows.map((r) => [r.label, r.value, r.aria ?? null]);

test("AC-9: rows per state", () => {
  expect(pick(resourceRows(fresh, "running", NOW))).toEqual([["CPU", "3%", null], ["Memory", "412 MB", null], ["Workspaces", "1.7 GB", null]]);
  expect(resourceRows(fresh, "running", NOW)[0].title).toBe("7 processes");
  const measuring = { ...fresh, cpu_pct: null, mem_bytes: null, processes: null, workspaces_bytes: null, workspaces_sampled_at: null };
  expect(pick(resourceRows(measuring, "running", NOW))).toEqual([["CPU", "…", "Measuring"], ["Memory", "…", "Measuring"]]);
});

test("Q-4: running with no sample file (sampled_at null, e.g. an older daemon) reads — named No recent sample, never Measuring", () => {
  const none: OverviewResources = { sampled_at: null, cpu_pct: null, mem_bytes: null, processes: null, workspaces_bytes: null, workspaces_sampled_at: null };
  expect(pick(resourceRows(none, "running", NOW))).toEqual([["CPU", "—", "No recent sample"], ["Memory", "—", "No recent sample"]]);
  expect(pick(resourceRows({ ...none, sampled_at: "not a date" }, "running", NOW))).toEqual([["CPU", "—", "No recent sample"], ["Memory", "—", "No recent sample"]]);
});

test("AC-9: rows per state (stale and stopped)", () => {
  const stale = { ...fresh, sampled_at: "2026-11-26T19:49:40Z", cpu_pct: null, mem_bytes: null, processes: null };
  expect(pick(resourceRows(stale, "running", NOW))).toEqual([["CPU", "—", "No recent sample"], ["Memory", "—", "No recent sample"], ["Workspaces", "1.7 GB", null]]);
  for (const d of ["stopped", "not_installed", "unknown"] as const) {
    expect(pick(resourceRows(stale, d, NOW))).toEqual([["Workspaces", "1.7 GB", null]]);
    expect(resourceRows({ ...stale, workspaces_bytes: null }, d, NOW)).toEqual([]);
  }
  expect(resourceRows(undefined, "running", NOW)).toEqual([]);
  expect(resourceRows(null, "running", NOW)).toEqual([]);
});
