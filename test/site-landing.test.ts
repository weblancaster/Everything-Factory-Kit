import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE = join(import.meta.dir, "..", "site");
const html = readFileSync(join(SITE, "index.html"), "utf8");
const css = readFileSync(join(SITE, "styles.css"), "utf8");
const body = html.slice(html.indexOf("<body"));
const text = body.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");

describe("luxury landing", () => {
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
    const tok = (n: string) => css.match(new RegExp(`--${n}:\\s*(#[0-9a-f]{6}|rgba\\([^)]*\\))`, "i"))![1]!;
    const rgb = (v: string): number[] => v.startsWith("#") ? [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)) : v.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    const over = (fg: string, bg: string) => {
      const a = fg.startsWith("#") ? 1 : Number(fg.match(/[\d.]+/g)![3]);
      const f = rgb(fg), b = rgb(bg);
      return f.map((c, i) => c * a + b[i]! * (1 - a));
    };
    const lum = (c: number[]) => {
      const l = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * l[0]! + 0.7152 * l[1]! + 0.0722 * l[2]!;
    };
    const ratio = (fg: string, bg: string) => { const [x, y] = [lum(over(fg, bg)), lum(rgb(bg))].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    for (const fg of ["bone", "bone-2"]) for (const bg of ["basalt", "concrete"]) expect(ratio(tok(fg), tok(bg))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(tok("basalt"), tok("amber"))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(tok("amber"), tok("basalt"))).toBeGreaterThanOrEqual(4.5);
  });

  test("palette guard: monochrome + amber only", () => {
    const ok = new Set(["#050608", "#0d0f13", "#d99036", "#e4dfd3", "#000", "#fff", "#000000", "#ffffff"]);
    const hexes = (css.match(/#[0-9a-f]{3,8}\b/gi) ?? []).map((h) => h.toLowerCase());
    expect(hexes.filter((h) => !ok.has(h))).toEqual([]);
    const triples = new Set(["5,6,8", "13,15,19", "217,144,54", "228,223,211", "0,0,0"]);
    const rgbas = [...css.matchAll(/rgba?\(([^)]*)\)/gi)].map((m) => m[1]!.split(",").slice(0, 3).map((x) => x.trim()).join(","));
    expect(rgbas.filter((t) => !triples.has(t))).toEqual([]);
    expect(css).not.toMatch(/\b(hsla?|oklch|lab)\(/i);
  });

  test("sharp corners only", () => {
    const radii = [...css.matchAll(/border-radius:\s*([^;}]+)/g)].map((m) => m[1]!.trim());
    expect(radii.filter((r) => r !== "0")).toEqual([]);
  });

  test("canvases + drone markup", () => {
    expect(body).toMatch(/<canvas[^>]*class="atmos"[^>]*aria-hidden="true"|<canvas[^>]*aria-hidden="true"[^>]*class="atmos"/);
    const vis = body.match(/<canvas[^>]*id="stack"[^>]*>/)?.[0] ?? "";
    expect(vis).toContain('tabindex="0"');
    expect(vis).toMatch(/aria-label="[^"]+"/);
    expect(body).toMatch(/<button[^>]*id="drone"[^>]*aria-pressed="false"/);
  });

  test("AudioContext only created inside the click handler", () => {
    const js = readFileSync(join(SITE, "atmos.js"), "utf8");
    const start = js.indexOf("/* drone */");
    expect(start).toBeGreaterThan(-1);
    const drone = js.slice(start);
    const click = drone.indexOf('addEventListener("click"');
    expect(click).toBeGreaterThan(-1);
    expect(drone.indexOf("AudioContext")).toBeGreaterThan(click);
    expect(js.slice(0, start)).not.toContain("AudioContext");
  });
});
