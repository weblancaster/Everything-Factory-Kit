import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { runUsageText, type TaskRun } from "@/actions";
import type { Overview, OverviewCostWindow } from "@/overview";
import { HealthView, spendCaption } from "./Health";
import { FULL } from "./overview.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const win = (o: Partial<OverviewCostWindow> = {}): OverviewCostWindow => ({ usd: 1.234, priced_runs: 3, unpriced_runs: 0, usage_runs: 3, total_runs: 3, price_tables: ["2026-11-01"], ...o });
const withCost = (today: Partial<OverviewCostWindow>, week: Partial<OverviewCostWindow>): Overview => ({ ...FULL, cost: { today: win(today), week: win(week) } });

test("spend card: values, sub-line and caption", () => {
  const t = text(html(<HealthView data={withCost({ usd: 0.5 }, { usd: 12.345 })} />));
  expect(t).toContain("Spend (est.)");
  expect(t).toContain("$0.50 today");
  expect(t).toContain("$12.35 last 7 days");
  expect(t).toContain("Estimated from token counts · price table 2026-11-01");
  expect(html(<HealthView data={FULL} />).match(/data-metric-chart=/g)?.length).toBe(5);
});

test("spend card: loading is busy", () => {
  expect(html(<HealthView loading />)).toMatch(/data-metric-chart="Spend \(est\.\)" aria-busy="true"/);
});

test("spend card: error panel replaces cards", () => {
  expect(text(html(<HealthView error={{ code: "NOT_INSTALLED", message: "x" }} />))).not.toContain("Spend (est.)");
});

test("spend card: null today and null week never show $0.00", () => {
  const t = text(html(<HealthView data={withCost({ usd: null, priced_runs: 0, price_tables: [] }, { usd: null, priced_runs: 0, price_tables: [] })} />));
  expect(t).toContain("No priced usage in the last 7 days");
  expect(t).toContain("no priced runs yet");
  expect(t).not.toContain("$0.00");
  expect(html(<HealthView data={withCost({ usd: null }, {})} />)).toContain('aria-label="Spend today: no data"');
});

test("spend caption: tables, unpriced and coverage", () => {
  expect(spendCaption(win({ price_tables: ["a", "b"], unpriced_runs: 2 }))).toBe("Estimated from token counts · price table a, b · 2 runs without a price (7 days)");
  expect(spendCaption(win({ usage_runs: 2, total_runs: 3 }))).toContain(" · usage for 2/3 runs");
  expect(spendCaption(win())).not.toContain("usage for");
});

test("stale badge shown then cleared", () => {
  expect(text(html(<HealthView data={FULL} stale staleMinutes={3} />))).toContain("Stale · updated 3 min ago");
  expect(text(html(<HealthView data={FULL} />))).not.toContain("Stale");
});

test("run row usage text", () => {
  const base: TaskRun = { run_id: "r1", started_at: "x", outcome: "verified_pass" };
  expect(runUsageText({ ...base, usage_source: "harness", input_tokens: 1234, output_tokens: 56, cost_usd: 0.012 })).toBe("1,234 in / 56 out tokens · $0.012000 est.");
  expect(runUsageText({ ...base, usage_source: "harness", input_tokens: 1, output_tokens: 2, cost_usd: 0 })).toContain("$0.000000 est.");
  expect(runUsageText({ ...base, usage_source: "harness", input_tokens: 1, output_tokens: 2 })).toBe("1 in / 2 out tokens · cost unavailable");
  expect(runUsageText(base)).toBe("usage unknown");
  expect(runUsageText({ ...base, usage_source: "none" })).toBe("usage unknown");
});
