import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { HealthView } from "./Health";
import { minutesPerTask } from "./overviewLayout";
import { EMPTY, FULL, PARTIAL } from "./overview.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("numbers match the payload: metric values (AC-13)", () => {
  const out = html(<HealthView data={FULL} />);
  expect(out).toMatch(/data-metric-chart="In flight"[\s\S]*?data-value[^>]*>17<span[^>]*> tasks</);
  expect(out).toMatch(/data-metric-chart="Released \(7d\)"[\s\S]*?data-value[^>]*>15</);
  expect(out).toMatch(/data-metric-chart="Pass rate"[\s\S]*?data-value[^>]*>92<span[^>]*>\.4 %</);
  expect(out).toMatch(/data-metric-chart="Time per task"[\s\S]*?data-value[^>]*>100<span[^>]*> min \/ task</);
  // deltas from metrics.deltas, never recomputed
  expect(out).toContain("+5 7d");
  expect(out).toContain("+1 7d");
  expect(out).toContain("+4.4 pt 7d");
  expect(out).toContain("\u2212500 min 7d");
});

test("each metric chart is its own card", () => {
  expect(html(<HealthView data={FULL} />).match(/data-metric-chart=/g)?.length).toBe(4);
});

test("loading: metrics busy (AC-12)", () => {
  expect(html(<HealthView loading />).match(/aria-busy="true"/g)!.length).toBeGreaterThanOrEqual(4);
});

test("error: remediation and Retry; metrics hidden (AC-9, AC-12)", () => {
  const a = text(html(<HealthView error={{ code: "NOT_INSTALLED", message: "efk not found" }} onRetry={() => {}} />));
  expect(a).toContain("Couldn't read the factory. NOT_INSTALLED");
  expect(a).toContain("Install the efk CLI");
  expect(a).toContain("Retry");
  expect(a).not.toContain("Pass rate");
  expect(text(html(<HealthView error={{ code: "WEIRD", message: "raw message" }} />))).toContain("raw message");
});

test("partial: null metrics and huge counts (AC-12)", () => {
  const out = html(<HealthView data={PARTIAL} />);
  expect(out).toContain("Pass rate: no data");
  expect(out).toMatch(/data-metric-chart="In flight"[\s\S]*?data-value[^>]*>1,234,590</);
  const pass = out.slice(out.indexOf('data-metric-chart="Pass rate"'), out.indexOf('data-metric-chart="Time per task"'));
  expect(pass).not.toContain("data-delta");
});

test("owner feedback: metric cards 2-up below lg, one row of 4 from lg (1024px)", () => {
  const out = html(<HealthView data={FULL} />);
  const grid = out.match(/<div class="([^"]*)"><div data-metric-chart/)?.[1] ?? "";
  expect(grid.split(" ")).toEqual(expect.arrayContaining(["grid-cols-2", "lg:grid-cols-4"]));
  expect(grid).not.toContain("xl:grid-cols-4");
});

test("AC-7: minutesPerTask and the Time per task card", () => {
  expect(minutesPerTask(0.4)).toBe(150);
  expect(minutesPerTask(0)).toBeNull();
  expect(minutesPerTask(null)).toBeNull();
  const out = html(<HealthView data={EMPTY} />);
  expect(out).toContain('data-metric-chart="Time per task"');
  expect(out).toContain("Time per task: no data");
  expect(text(html(<HealthView data={FULL} />))).toContain("min / task");
});
