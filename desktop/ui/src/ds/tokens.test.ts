import { expect, test } from "bun:test";
import { join } from "node:path";
import { DS_DIR, coreTokens, read, reducedDecls, themeTokens } from "./css";

export const APP_TOKENS: Record<string, string> = {
  canvas: "#e4e2de", panel: "#efeeeb", card: "#ffffff", frame: "#2b2b2b",
  ink: "#17181a", "ink-2": "#4d4f54", line: "rgba(23,24,26,.08)", "line-strong": "#7a7c81",
  accent: "var(--amber)", "accent-2": "#7b8cf0", "accent-ink": "#7f4b0c", "accent-2-ink": "#3346b8",
  "ok-ink": "#1a6b3a", "warn-ink": "#6b5600", "bad-ink": "#a8221b", "running-ink": "#3346b8", "human-ink": "#5f3db5",
  "ok-fill": "color-mix(in srgb, var(--ok) 16%, transparent)",
  "warn-fill": "color-mix(in srgb, var(--warn) 16%, transparent)",
  "bad-fill": "color-mix(in srgb, var(--bad) 16%, transparent)",
  "running-fill": "color-mix(in srgb, var(--running) 16%, transparent)",
  "human-fill": "color-mix(in srgb, var(--human) 16%, transparent)",
  "accent-fill": "color-mix(in srgb, var(--accent) 16%, transparent)",
  "accent-2-fill": "color-mix(in srgb, var(--accent-2) 16%, transparent)",
  "bar-top": "var(--card)", "bar-bottom": "transparent", "bar-rule": "var(--ink)",
  "bar-highlight-accent": "var(--accent-fill)", "bar-rule-accent": "var(--accent)",
  "bar-highlight-accent-2": "var(--accent-2-fill)", "bar-rule-accent-2": "var(--accent-2)",
  "chart-grid": "var(--line)",
  glass: "rgba(255,255,255,.55)", "glass-blur": "20px",
  focus: "#7f4b0c", "focus-width": "2px", "focus-offset": "2px",
  "stroke-icon": "1.5px", "stroke-rule": "2px",
  "radius-sm": "10px", "radius-md": "16px", "radius-lg": "24px", "radius-xl": "32px", "radius-pill": "999px",
  "shadow-1": "0 1px 2px rgba(23,24,26,.06)", "shadow-2": "0 8px 24px rgba(23,24,26,.08)",
  "space-1": "4px", "space-2": "8px", "space-3": "12px", "space-4": "16px", "space-5": "24px", "space-6": "32px", "space-7": "48px",
  "text-caption": "12px", "text-label": "13px", "text-body": "14px", "text-heading": "20px",
  "text-title": "28px", "text-display": "40px", "text-metric": "48px",
  "leading-tight": "1.1", "leading-body": "1.45", "tracking-tight": "-0.02em", "tracking-brand": "0.12em",
  "weight-regular": "400", "weight-medium": "500", "weight-strong": "600",
  "motion-fast": "120ms", "motion-base": "200ms", "motion-slow": "280ms",
  "motion-move-fast": "120ms", "motion-move-base": "200ms", "motion-move-slow": "280ms",
  "ease-out": "cubic-bezier(.23,1,.32,1)", "ease-in-out": "cubic-bezier(.77,0,.175,1)",
  "z-base": "0", "z-sticky": "10", "z-overlay": "100", "z-toast": "200",
  "rail-width": "72px", "header-height": "72px",
};

test("theme.css declares exactly the planned app tokens with planned values", () => {
  const theme = themeTokens();
  expect(Object.fromEntries(theme)).toEqual(APP_TOKENS);
});

test("theme.css never redeclares a core token (T8)", () => {
  const core = coreTokens();
  expect(core.size).toBe(17); // design/tokens.css today (plan prose says 19; file has 17)
  expect([...themeTokens().keys()].filter((k) => core.has(k))).toEqual([]);
});

test("reduced motion zeroes only the move-motion tokens (A-AC5)", () => {
  const reduced = reducedDecls(read(join(DS_DIR, "theme.css")));
  expect(Object.fromEntries(reduced)).toEqual({
    "motion-move-fast": "0s", "motion-move-base": "0s", "motion-move-slow": "0s",
  });
});
