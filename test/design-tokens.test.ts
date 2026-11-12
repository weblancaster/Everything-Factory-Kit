import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fpath } from "../src/ctx";
import { startWatch } from "../src/watch/server";
import { cli, draft, mkCtx } from "./helpers";

const TOKENS_PATH = "design/tokens.css";
const SITE_STYLES_PATH = "site/styles.css";
const WATCH_PAGE_PATH = "src/watch/page.ts";
const INDEX_PATH = "design/index.html";
const SITE_BASE_FIXTURE_PATH = "test/fixtures/site-styles.base.css";

const BASE_EXPECTED: Record<string, string> = {
  "--basalt": "#050608",
  "--concrete": "#0d0f13",
  "--amber": "#d99036",
  "--bone": "#e4dfd3",
  "--bone-2": "rgba(228,223,211,.72)",
  "--hair": "rgba(228,223,211,.1)",
  "--hair-2": "rgba(228,223,211,.18)",
  "--glow": "rgba(217,144,54,.14)",
  "--sans": '"Helvetica Neue",-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif',
  "--mono": 'ui-monospace,"SF Mono",Menlo,monospace',
};

function baseRootBlock(css: string): string {
  const m = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!m) throw new Error("missing :root block");
  return m[1] ?? "";
}

function declarations(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]*)/gi)) out[m[1]!] = (m[2] ?? "").trim();
  return out;
}

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace(/^#/, "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function relLum(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const toLinear = (n: number): number => {
    const c = n / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrast(a: string, b: string): number {
  const l1 = relLum(a);
  const l2 = relLum(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function hue(hex: string): number {
  const [r0, g0, b0] = hexToRgb(hex);
  const r = r0 / 255;
  const g = g0 / 255;
  const b = b0 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

describe("design tokens", () => {
  test("AC-1 base :root matches canonical site token table", () => {
    const css = readFileSync(TOKENS_PATH, "utf8");
    const map = declarations(baseRootBlock(css));
    for (const [token, value] of Object.entries(BASE_EXPECTED)) {
      expect(norm(map[token] ?? "")).toBe(norm(value));
    }
  });

  test("AC-2 site :root declarations match tokens.css site tokens and only token lines differ from base fixture", () => {
    const tokensCss = readFileSync(TOKENS_PATH, "utf8");
    const siteCss = readFileSync(SITE_STYLES_PATH, "utf8");
    const baseCss = readFileSync(SITE_BASE_FIXTURE_PATH, "utf8");
    const tokenMap = declarations(baseRootBlock(tokensCss));
    const siteMap = declarations(baseRootBlock(siteCss));

    for (const [token, value] of Object.entries(BASE_EXPECTED)) {
      expect(norm(siteMap[token] ?? "")).toBe(norm(value));
      expect(norm(siteMap[token] ?? "")).toBe(norm(tokenMap[token] ?? ""));
    }

    const rootRe = /:root\{[^}]+\}/;
    const baseRoot = baseCss.match(rootRe)?.[0];
    const siteRoot = siteCss.match(rootRe)?.[0];
    expect(baseRoot).toBeTruthy();
    expect(siteRoot).toBeTruthy();

    const normalized = baseCss.replace(rootRe, siteRoot ?? "");
    expect(siteCss).toBe(normalized);
  });

  test("AC-3 status tokens meet WCAG contrast >= 4.5 on basalt and concrete", () => {
    const map = declarations(baseRootBlock(readFileSync(TOKENS_PATH, "utf8")));
    for (const token of ["--ok", "--warn", "--bad", "--running", "--human"]) {
      const color = map[token];
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrast(color!, "#050608")).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color!, "#0d0f13")).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("AC-4 warn hue differs from amber by at least 20 degrees", () => {
    const map = declarations(baseRootBlock(readFileSync(TOKENS_PATH, "utf8")));
    const amber = hue(map["--amber"]!);
    const warn = hue(map["--warn"]!);
    const diff = Math.abs(warn - amber);
    const wrapped = Math.min(diff, 360 - diff);
    expect(wrapped).toBeGreaterThanOrEqual(20);
  });

  test("AC-5 tokens.css has one reduced-motion media rule and motion token behavior", () => {
    const css = readFileSync(TOKENS_PATH, "utf8");
    const mediaMatches = [...css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/g)];
    expect(mediaMatches).toHaveLength(1);
    const mediaDecls = declarations(mediaMatches[0]?.[1] ?? "");
    expect(norm(mediaDecls["--motion"] ?? "")).toBe("0s");

    const base = declarations(baseRootBlock(css));
    const baseMotion = norm(base["--motion"] ?? "");
    expect(baseMotion).not.toBe("0s");
    expect(baseMotion).toMatch(/s$/);

    const topLevelRules = (css.match(/\{/g) ?? []).length - (css.match(/:root\s*\{/g) ?? []).length;
    expect(topLevelRules).toBe(1);
  });

  test("AC-6 page.ts has no hex/rgb literals outside embedded tokens text", () => {
    const src = readFileSync(WATCH_PAGE_PATH, "utf8");
    expect(src).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(src).not.toMatch(/rgba?\(/i);
  });

  test("AC-7 watch / serves one html doc with embedded tokens and no linked stylesheet", async () => {
    const ctx = mkCtx();
    const template = draft(ctx);
    const init = await cli(ctx, "init", "--from", template);
    expect(init.code).toBe(0);
    writeFileSync(fpath(ctx, "efk.yaml"), readFileSync("test/fixtures/watch/efk.yaml", "utf8"));
    writeFileSync(fpath(ctx, "events.jsonl"), "");
    mkdirSync(fpath(ctx, "runs"), { recursive: true });

    const srv = startWatch(ctx, 0);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("--basalt:#050608");
      expect(html).not.toMatch(/<link\s+rel="stylesheet"/i);
      expect((html.match(/<!doctype html>/gi) ?? []).length).toBe(1);
      expect((html.match(/<html\b/gi) ?? []).length).toBe(1);
    } finally {
      srv.stop();
    }
  });

  test("AC-8 every token declared in tokens.css appears in design/index.html", () => {
    const css = readFileSync(TOKENS_PATH, "utf8");
    const html = readFileSync(INDEX_PATH, "utf8");
    const tokens = Object.keys(declarations(baseRootBlock(css)));
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) expect(html).toContain(token);
  });
});
