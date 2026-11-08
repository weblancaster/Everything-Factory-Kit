import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SITE = join(ROOT, "site");
const INDEX = join(SITE, "index.html");
const CSS = join(SITE, "styles.css");

const read = (path: string) => readFileSync(path, "utf8");
const pages = () => readdirSync(SITE).filter((f) => f.endsWith(".html")).map((f) => join(SITE, f));

const collectFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(path));
    else out.push(path);
  }
  return out;
};

const luminance = (hex: string): number => {
  const n = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(n.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
};

const contrast = (a: string, b: string): number => {
  const [l1, l2] = [luminance(a), luminance(b)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

const rootTokens = (css: string): Record<string, string> => {
  const root = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? "";
  return Object.fromEntries([...root.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
};

describe("site", () => {
  test("AC-1 secrecy: no internals in any page", () => {
    const banned = [
      "efk", "factory\\.yaml", "plan", "produce", "verify", "release", "reviewer", "rubric",
      "event log", "events\\.jsonl", "adapter", "harness", "claude code", "codex", "pi",
      "antigravity", "hermes", "github", "open source", "mit", "bun", "terminal",
    ];
    for (const file of pages()) {
      const html = read(file);
      for (const word of banned) {
        expect(`${file}:${word}:${new RegExp(`\\b${word}\\b`, "i").test(html)}`).toBe(`${file}:${word}:false`);
      }
    }
  });

  test("AC-2 no repo links", () => {
    for (const file of pages()) {
      for (const m of read(file).matchAll(/href="([^"]*)"/g)) expect(m[1]).not.toContain("github.com");
    }
  });

  test("AC-3 no external requests", () => {
    for (const file of collectFiles(SITE)) {
      const body = read(file.endsWith(".png") ? INDEX : file);
      if (file.endsWith(".html")) {
        for (const m of body.matchAll(/<(?:link|script|img)[^>]+(?:href|src)="([^"]+)"/g)) {
          const ref = m[1] ?? "";
          // canonical is metadata, not a request
          if (ref === "https://everythingfactory.io/") continue;
          expect(ref.startsWith("http://") || ref.startsWith("https://")).toBe(false);
        }
      }
      if (file.endsWith(".css")) expect(body).not.toMatch(/url\((['"]?)https?:\/\//i);
    }
  });

  test("AC-3 weight: site under 45,000 B excluding og.png and favicon; og.png is 1200x630 PNG <= 40,960 B", () => {
    const bytes = collectFiles(SITE)
      .filter((f) => !f.endsWith("favicon.svg") && !f.endsWith("og.png"))
      .reduce((sum, f) => sum + statSync(f).size, 0);
    expect(bytes).toBeLessThan(45000);

    const png = readFileSync(join(SITE, "og.png"));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
    expect(png.length).toBeLessThanOrEqual(40960);
  });

  test("AC-4 metadata", () => {
    const html = read(INDEX);
    const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
    const desc = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(title.length).toBeGreaterThan(0);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(desc.length).toBeGreaterThan(0);
    expect(desc.length).toBeLessThanOrEqual(155);
    expect(html).toContain('<html lang="en"');
    expect(html).toContain('<link rel="canonical" href="https://everythingfactory.io/">');
    expect(html).toContain('property="og:image" content="https://everythingfactory.io/og.png"');
    expect(html).toContain('name="twitter:image" content="https://everythingfactory.io/og.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('property="og:title"');
    expect(html).toContain('property="og:description"');

    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? "null") as {
      "@graph": Array<{ "@type": string; name: string; url: string }>;
    };
    expect(ld["@graph"].map((n) => n["@type"]).sort()).toEqual(["Organization", "WebSite"]);
    for (const n of ld["@graph"]) {
      expect(n.name).toBe("Everything Factory");
      expect(n.url).toBe("https://everythingfactory.io/");
    }
    for (const file of pages()) expect(read(file)).not.toMatch(/Everything Factory Kit/);
  });

  test("AC-5 search files", () => {
    expect(read(join(SITE, "robots.txt"))).toContain("Sitemap: https://everythingfactory.io/sitemap.xml");
    expect(read(join(SITE, "sitemap.xml"))).toContain("<loc>https://everythingfactory.io/</loc>");
  });

  test("AC-6 no sign-up", () => {
    for (const file of pages()) expect(read(file)).not.toMatch(/<form\b|<input\b|mailto:/i);
  });

  test("AC-8 vercel.json CSP unchanged; page is CSP-clean", () => {
    const vercel = JSON.parse(read(join(SITE, "vercel.json"))) as {
      cleanUrls: boolean;
      trailingSlash: boolean;
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    expect(vercel.cleanUrls).toBe(true);
    expect(vercel.trailingSlash).toBe(false);
    const headers = Object.fromEntries((vercel.headers[0]?.headers ?? []).map((h) => [h.key, h.value]));
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["Content-Security-Policy"]).toBe("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'");

    for (const file of pages()) {
      const html = read(file);
      expect(html).not.toMatch(/<style\b/i);
      expect(html).not.toMatch(/\sstyle\s*=/i);
      for (const m of html.matchAll(/<script\b([^>]*)>/g)) {
        const attrs = m[1] ?? "";
        expect(attrs.includes('type="application/ld+json"') || /\ssrc="\/main\.js"/.test(` ${attrs}`)).toBe(true);
      }
    }
  });

  test("AC-9 contrast of text token pairs", () => {
    const t = rootTokens(read(CSS));
    const pairs: Array<[string, string]> = [
      ["ink", "paper"], ["ink", "card"], ["ink-2", "paper"], ["ink-2", "card"],
      ["ink-3", "paper"], ["ink-3", "card"], ["accent", "paper"], ["accent", "card"],
      ["bad", "bad-bg"], ["bad", "paper"], ["ok", "ok-bg"], ["paper", "ink"],
    ];
    for (const [fg, bg] of pairs) {
      const a = t[fg];
      const b = t[bg];
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(`${fg}/${bg}:${contrast(a ?? "#000000", b ?? "#000000") >= 4.5}`).toBe(`${fg}/${bg}:true`);
    }
    expect(t["ink-3"]).toBe("#6b6a63");
    // light text on the dark setup section
    for (const fg of ["#a9a79e", "#c9c7bd", "#e0b766"]) expect(contrast(fg, t["ink"] ?? "#000000")).toBeGreaterThanOrEqual(4.5);
  });

  test("AC-10 accessibility and 404", () => {
    for (const file of pages()) {
      const html = read(file);
      for (const img of html.match(/<img\b[^>]*>/g) ?? []) expect(img).toMatch(/\balt="/);
      for (const button of html.match(/<button\b[\s\S]*?<\/button>/g) ?? []) {
        const label = button.match(/aria-label="([^"]+)"/)?.[1] ?? "";
        expect((button.replace(/<[^>]+>/g, "").trim() + label).length).toBeGreaterThan(0);
      }
    }
    const css = read(CSS);
    expect(css).toMatch(/\.pause\{[^}]*width:44px/);
    expect(css).toMatch(/\.pause\{[^}]*min-height:44px/);
    expect(read(INDEX)).toMatch(/id="pause"[^>]*aria-pressed="false"/);

    const path404 = join(SITE, "404.html");
    expect(existsSync(path404)).toBe(true);
    const html = read(path404);
    expect(html).toContain("<title>Page not found · Everything Factory</title>");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/styles.css"');
    const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
    for (const m of html.matchAll(/class="([^"]+)"/g)) {
      for (const cls of (m[1] ?? "").split(/\s+/)) expect(`${cls}:${defined.has(cls)}`).toBe(`${cls}:true`);
    }
    for (const cls of ["sec", "label", "body"]) expect(html).not.toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
  });

  test("AC-12 diff scope", () => {
    try {
      execSync("git rev-parse --verify -q origin/main", { cwd: ROOT, stdio: "ignore" });
    } catch {
      return; // shallow CI checkout has no origin/main ref; scope check is local-only
    }
    const allowed = new Set([
      "test/site.test.ts",
      "README.md",
      "docs/reference.md",
      ".gitattributes",
      "templates/draft.example.yaml",
      "test/fixtures/readme-v1.md",
      "test/examples.test.ts",
      "test/portable-runtime.test.ts",
      "test/unit.test.ts",
      "src/shell.ts",
      "src/checks.ts",
      "src/spawn.ts",
      "src/commands/work.ts",
      "src/commands/approve.ts",
      "src/commands/doctor.ts",
      "src/commands/exec.ts",
      "src/cli.ts",
      "src/config.ts",
      "src/challenge.ts",
      "src/events.ts",
      "src/replay.ts",
      "src/state.ts",
      "src/watch/model.ts",
      "examples/content-marketing/factory.yaml",
      "examples/customer-support/factory.yaml",
      "examples/data-analytics/factory.yaml",
      "examples/research-report/factory.yaml",
      "examples/sales-outreach/factory.yaml",
      "examples/software/factory.yaml",
      "seeds/content.yaml",
      "seeds/research-decision.yaml",
      "seeds/software.yaml",
      "README.md",
      "AGENTS.md",
      "FACTORY.md",
      "SKILL.md",
      "factory/draft.yaml",
      "schema/efk.schema.json",
      "docs/reference.md",
      "docs/dogfood.md",
      "test/watch-model.test.ts",
    ]);
    const changed = execSync("git diff --name-only origin/main", { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const file of changed) expect(`${file}:${file.startsWith("site/") || allowed.has(file)}`).toBe(`${file}:true`);
  });
});
