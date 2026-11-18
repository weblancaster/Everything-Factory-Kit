import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { MetricChart, chartGeometry, chartLabel, formatDelta } from "./MetricChart";

const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;

test("7 points render one line path (AC-7b)", () => {
  const g = chartGeometry([12, 14, 11, 15, 18, 16, 17]);
  expect(g.segments.length).toBe(1);
  expect(g.segments[0].length).toBe(7);
  const out = html(<MetricChart label="In flight" tone="running" value={17} series={[12, 14, 11, 15, 18, 16, 17]} delta={5} />);
  expect(count(out, /data-line/g)).toBe(1);
  expect(count(out, /data-end/g)).toBe(1);
  expect(out).toContain("Last 7 days");
});

test("null point splits the line (AC-7b)", () => {
  const g = chartGeometry([80, 82, null, 90, 91, 92, 93]);
  expect(g.segments.map((s) => s.length)).toEqual([2, 4]);
  const out = html(<MetricChart label="Pass rate" tone="accent-2" value={93} series={[80, 82, null, 90, 91, 92, 93]} delta={13} />);
  expect(count(out, /data-line/g)).toBe(2);
});

test("isolated points draw no line; end dot sits on the last non-null point", () => {
  const g = chartGeometry([80, null, 90, null, null, 70, null]);
  expect(g.segments.map((s) => s.length)).toEqual([1, 1, 1]);
  expect(g.last?.i).toBe(5);
  const out = html(<MetricChart label="Pass rate" tone="accent-2" value={null} series={[80, null, 90, null, null, 70, null]} delta={null} />);
  expect(count(out, /data-line/g)).toBe(0);
  expect(count(out, /data-end/g)).toBe(1);
});

test("flat series renders at mid-height (AC-7b)", () => {
  const g = chartGeometry([3, 3, 3, 3, 3, 3, 3], 120, 40);
  expect(new Set(g.segments[0].map((p) => p.y))).toEqual(new Set([20]));
  expect(g.segments[0][0].x).toBe(4);
  expect(g.segments[0][6].x).toBe(116);
});

test("all-null and empty series: no path, no dot, '—' value, no-data label", () => {
  for (const s of [[null, null, null, null, null, null, null], []]) {
    expect(chartGeometry(s)).toEqual({ segments: [], last: null });
    const out = html(<MetricChart label="Pass rate" tone="accent-2" value={null} series={s} delta={null} />);
    expect(out).not.toContain("data-line");
    expect(out).not.toContain("data-end");
    expect(out).not.toContain("data-delta");
    expect(out).toContain("Pass rate, last 7 days, no data");
    expect(out).toContain("—");
  }
});

test("min maps to bottom, max to top; huge values stay finite", () => {
  const g = chartGeometry([0, 1e12], 120, 40, 4);
  expect(g.segments[0][0].y).toBe(36);
  expect(g.segments[0][1].y).toBe(4);
});

test("aria-label states first and last values (AC-7b)", () => {
  expect(chartLabel("In flight", [12, 14, 17], 0, "tasks")).toBe("In flight, last 7 days, from 12 tasks to 17 tasks");
  expect(chartLabel("Pass rate", [null, 88, null, 92.4, null], 1, "%")).toBe("Pass rate, last 7 days, from 88.0 % to 92.4 %");
  const out = html(<MetricChart label="In flight" tone="running" value={17} series={[12, 17]} delta={5} unit="tasks" />);
  expect(out).toContain('role="img"');
  expect(out).toContain('aria-label="In flight, last 7 days, from 12 tasks to 17 tasks"');
});

test("delta label: signed, U+2212 minus, zero unsigned", () => {
  expect(formatDelta(5, 0)).toBe("+5");
  expect(formatDelta(4.4, 1, "%")).toBe("+4.4%");
  expect(formatDelta(-2.3, 1)).toBe("\u22122.3");
  expect(formatDelta(0, 0)).toBe("0");
  expect(formatDelta(-0.04, 1)).toBe("0.0");
  expect(formatDelta(null, 0)).toBeNull();
  expect(formatDelta(1234567, 0)).toBe("+1,234,567");
});

test("value formatting and tones: accents are strokes, not text", () => {
  const out = html(<MetricChart label="Throughput" tone="accent" value={6.4} fractionDigits={1} unit="/h" series={[1, 2]} delta={2.3} />);
  expect(out).toMatch(/data-value[^>]*>6<span[^>]*>\.4 \/h<\/span>/);
  expect(out).toContain("stroke-accent");
  expect(out).toContain("fill-accent-fill");
  expect(out).not.toMatch(/text-accent\b/);
  expect(out).toContain("+2.3 7d");
});

test("loading shows skeleton and busy state", () => {
  const out = html(<MetricChart label="In flight" tone="running" value={17} series={[1, 2]} delta={1} loading />);
  expect(out).toContain('aria-busy="true"');
  expect(out).toContain("data-skeleton");
  expect(out).not.toContain("data-line");
});
