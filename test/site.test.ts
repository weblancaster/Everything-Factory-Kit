import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SITE = join(ROOT, "site");
const INDEX = join(SITE, "index.html");
const CSS = join(SITE, "styles.css");
const JS = join(SITE, "main.js");
const README = join(ROOT, "README.md");

const read = (path: string) => readFileSync(path, "utf8");

const collectFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(path));
    else out.push(path);
  }
  return out;
};

const hexToRgb = (hex: string) => {
  const n = hex.replace("#", "");
  return [
    Number.parseInt(n.slice(0, 2), 16),
    Number.parseInt(n.slice(2, 4), 16),
    Number.parseInt(n.slice(4, 6), 16),
  ] as const;
};

const luminance = (hex: string): number => {
  const [r0, g0, b0] = hexToRgb(hex);
  const [r, g, b] = [r0, g0, b0].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
};

const contrast = (a: string, b: string): number => {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const [light, dark] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (light + 0.05) / (dark + 0.05);
};

describe("site", () => {
  test("AC-1 structure and section order", () => {
    const html = read(INDEX);
    expect(html).toContain("<header");
    expect(html).toContain("<main>");
    expect(html).toContain("<footer>");
    expect((html.match(/<h1[\\s>]/g) || []).length).toBe(1);

    const ids = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["loop", "approvals", "industries", "agents", "built-by-itself", "start"]);
  });

  test("AC-2 tokens match src/watch/page.ts", () => {
    const watch = read(join(ROOT, "src", "watch", "page.ts"));
    const css = read(CSS);
    const watchRoot = watch.match(/:root\s*\{([^}]+)\}/)?.[1] ?? "";
    const cssRoot = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? "";

    const pull = (src: string) => Object.fromEntries(
      [...src.matchAll(/--(bg|card|line|text|muted|ok|warn|bad|human)\s*:\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1] ?? "", (m[2] ?? "").toLowerCase()]),
    );

    const fromWatch = pull(watchRoot);
    const fromCss = pull(cssRoot);
    expect(fromCss).toEqual(fromWatch);
  });

  test("AC-3 no external requests", () => {
    const files = collectFiles(SITE);
    for (const file of files) {
      const body = read(file);
      if (file.endsWith(".html")) {
        for (const m of body.matchAll(/<(?:link|script)[^>]+(?:href|src)="([^"]+)"/g)) {
          const ref = m[1] ?? "";
          if (ref.startsWith("https://github.com/")) continue;
          expect(ref.startsWith("http://")).toBe(false);
          expect(ref.startsWith("https://")).toBe(false);
        }
      }
      if (file.endsWith(".css")) {
        expect(body).not.toMatch(/@import\s+url\((['"]?)https?:\/\//i);
        expect(body).not.toMatch(/url\((['"]?)https?:\/\//i);
      }
    }
  });

  test("AC-4 weight under 150KB excluding favicon", () => {
    const bytes = collectFiles(SITE)
      .filter((file) => !file.endsWith("favicon.svg"))
      .reduce((sum, file) => sum + statSync(file).size, 0);
    expect(bytes).toBeLessThan(150000);
  });

  test("AC-5 reduced motion", () => {
    const css = read(CSS);
    const js = read(JS);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation:none");
    expect(js).toContain("matchMedia('(prefers-reduced-motion: reduce)')");
  });

  test("AC-6 meta tags", () => {
    const html = read(INDEX);
    expect(html).toContain("<html lang=\"en\"");
    expect(html).toContain("<title>");
    expect(html).toContain("name=\"description\"");
    expect(html).toContain("property=\"og:title\"");
    expect(html).toContain("property=\"og:description\"");
    expect(html).toContain("property=\"og:image\" content=\"https://everythingfactory.io/og.svg\"");
    expect(html).toContain('name="viewport" content="width=device-width, initial-scale=1"');
  });

  test("AC-7 copy rules and agent chips", () => {
    const banned = /\b(revolutionary|magic|10x|seamless|effortless)\b/i;
    for (const file of collectFiles(SITE).filter((f) => f.endsWith(".html"))) {
      expect(read(file)).not.toMatch(banned);
    }

    const html = read(INDEX);
    for (const chip of ["Pi", "Antigravity", "Claude Code", "Codex"]) {
      expect(html).toContain(chip);
    }
  });

  test("AC-8 vercel.json headers", () => {
    const vercel = JSON.parse(read(join(SITE, "vercel.json"))) as {
      cleanUrls: boolean;
      trailingSlash: boolean;
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };

    expect(vercel.cleanUrls).toBe(true);
    expect(vercel.trailingSlash).toBe(false);

    const firstHeaderSet = vercel.headers[0];
    expect(firstHeaderSet).toBeDefined();
    const headers = Object.fromEntries((firstHeaderSet?.headers ?? []).map((h) => [h.key, h.value]));
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");

    const csp = headers["Content-Security-Policy"];
    expect(csp).toBe("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'");
    expect(csp).not.toMatch(/https?:\/\//i);
  });

  test("AC-9 no workflow files added", () => {
    const diff = execSync("git diff --name-only -- .github", { cwd: ROOT, encoding: "utf8" }).trim();
    expect(diff).toBe("");
  });

  test("AC-10 accessibility and contrast", () => {
    const html = read(INDEX);
    for (const imgTag of html.match(/<img\b[^>]*>/g) ?? []) {
      expect(imgTag).toMatch(/\balt="[^"]+"/);
    }

    for (const svgTag of html.match(/<svg\b[^>]*role="img"[^>]*>/g) ?? []) {
      expect(svgTag).toMatch(/\baria-label="[^"]+"/);
    }

    for (const button of html.match(/<button\b[\s\S]*?<\/button>/g) ?? []) {
      const label = button.match(/aria-label="([^"]+)"/)?.[1] ?? "";
      const text = button.replace(/<[^>]+>/g, "").trim();
      expect(text.length > 0 || label.length > 0).toBe(true);
    }

    const css = read(CSS);
    expect(css).toMatch(/\.copy\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.copy\{[^}]*min-width:44px/);

    const root = css.match(/:root\{([^}]+)\}/)?.[1] ?? "";
    const val = (name: string) => root.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? "#000000";

    const bg = val("bg");
    const card = val("card");
    const text = val("text");
    const muted = val("muted");

    expect(contrast(text, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(text, card)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(muted, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(muted, card)).toBeGreaterThanOrEqual(4.5);
  });

  test("AC-10b quick start parity", () => {
    const readme = read(README);
    const expected = readme.match(/## Quick start[\s\S]*?```sh\n([\s\S]*?)```/)?.[1]?.trim() ?? "";

    const html = read(INDEX);
    const preRaw = html.match(/<pre>([\s\S]*?)<\/pre>/)?.[1] ?? "";
    const actual = preRaw
      .replace(/<button[\s\S]*?<\/button>/, "")
      .replace(/&amp;/g, "&")
      .replace(/<[^>]+>/g, "")
      .trim();

    expect(actual).toBe(expected);
  });

  test("AC-10c 404 page", () => {
    const path404 = join(SITE, "404.html");
    expect(existsSync(path404)).toBe(true);
    const html = read(path404);
    expect(html).toContain("href=\"/\"");
    expect(html).toContain("href=\"/styles.css\"");
  });

  test("AC-11 stage dataset values", () => {
    const js = read(JS);
    for (const stage of ["plan", "produce", "verify", "release", "done"]) {
      expect(js).toContain(`'${stage}'`);
    }
    expect(js).toContain("document.documentElement.dataset.stage");
  });

  test("AC-12 diff scope", () => {
    const allowed = new Set(["README.md", "test/site.test.ts"]);
    const changed = execSync("git diff --name-only", { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!changed.some((f) => f.startsWith("site/"))) return;

    for (const file of changed) {
      expect(file.startsWith("site/") || allowed.has(file)).toBe(true);
    }
  });

  test("AC-13 industries parity", () => {
    const html = read(INDEX);
    const roles = [...html.matchAll(/data-role="([a-z-]+)"/g)].map((m) => m[1]);
    const checks = [...html.matchAll(/data-check="([a-z-]+)"/g)].map((m) => m[1]);

    const parseIds = (file: string) => [...read(file).matchAll(/id:\s*([a-z-]+)/g)].map((m) => m[1]);

    const sourceIds = new Set([
      ...parseIds(join(ROOT, "examples", "customer-support", "factory.yaml")),
      ...parseIds(join(ROOT, "examples", "content-marketing", "factory.yaml")),
      ...parseIds(join(ROOT, "examples", "research-report", "factory.yaml")),
    ]);

    for (const role of roles) expect(sourceIds.has(role)).toBe(true);
    for (const check of checks) expect(sourceIds.has(check)).toBe(true);
  });
});
