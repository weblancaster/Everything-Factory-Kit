import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE = join(import.meta.dir, "..", "site");
const html = readFileSync(join(SITE, "index.html"), "utf8");
const css = readFileSync(join(SITE, "styles.css"), "utf8");
const body = html.slice(html.indexOf("<body"));
const text = body.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");

describe("synthwave landing", () => {
  test("sections in order", () => {
    const ids = ["problem", "line", "features", "decisions", "uses", "finale"];
    const pos = ids.map((id) => body.indexOf(`id="${id}"`));
    expect(pos.every((p) => p > 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  test("feature + decision counts", () => {
    const tiles = body.match(/<li class="feat[^"]*">[\s\S]*?<h3>[^<]+<\/h3>\s*<p>[^<]+<\/p>/g) ?? [];
    expect(tiles.length).toBe(9);
    const rows = body.match(/<dt>[^<]+<\/dt>\s*<dd>[^<]+<\/dd>/g) ?? [];
    expect(rows.length).toBe(7);
  });
  test("no mechanism leaks", () => {
    const banned = [/events\.jsonl/i, /\.factory\b/i, /\bcapsule/i, /sha256/i, /\brubric/i, /result\.json/i, /pr\.json/i,
      /daemon\.json/i, /--confirm/, /--quote/, /\bworktree/i, /\blease\b/i, /replay\(/, /\befk\s/i];
    const metaText = (html.match(/content="[^"]*"/g) ?? []).join(" ") + " " + (html.match(/<title>[^<]*/)?.[0] ?? "");
    const hits = banned.filter((re) => re.test(text) || re.test(metaText)).map(String);
    expect(hits).toEqual([]);
  });

  test("CSP-safe", () => {
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"[^>]+href="https?:/i);
    expect(html).not.toMatch(/<script[^>]+src="https?:/i);
    expect(css).not.toMatch(/@import|url\(\s*["']?https?:/i);
  });

  test("reduced motion covers every animation", () => {
    const animated = [...css.matchAll(/([^{}]+)\{[^}]*animation:\s*(?!none)[^;}]+/g)].map((m) => m[1]!.trim());
    const rm = [...css.matchAll(/@media \(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\}\s*\}/g)].map((m) => m[1]).join(" ");
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const covered = (sel: string) => new RegExp(`(^|[,{}\\s])${esc(sel)}\\s*[,{]`).test(rm);
    const missing = animated.filter((sel) => !sel.startsWith("@") && !sel.split(",").every((x) => covered(x.trim())));
    expect(missing).toEqual([]);
  });

  test("contrast", () => {
    const tok = (n: string) => css.match(new RegExp(`--${n}:(#[0-9a-f]{6})`, "i"))![1]!;
    const lum = (hex: string) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    for (const fg of ["ink", "ink-2", "ink-3"]) {
      expect(ratio(tok(fg), tok("night"))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(tok(fg), tok("panel"))).toBeGreaterThanOrEqual(4.5);
    }
    // button text (--night) on both gradient stops
    for (const bg of ["neon-pink", "neon-violet"]) expect(ratio(tok("night"), tok(bg))).toBeGreaterThanOrEqual(4.5);
    // ghost button + nav link
    expect(ratio(tok("neon-cyan"), tok("night"))).toBeGreaterThanOrEqual(4.5);
  });
});
