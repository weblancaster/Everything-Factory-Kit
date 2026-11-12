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
  test("hero: factory headline, metadata, telemetry", () => {
    expect(body).toContain("<h1>Turn your AI into a factory.</h1>");
    const lede = body.match(/<p class="lede">([^<]+)<\/p>/)?.[1] ?? "";
    for (const w of [/plan/i, /buil/i, /check/i, /ship/i, /yes/i]) expect(lede).toMatch(w);
    expect(html).not.toMatch(/crew that checks/i);
    for (const re of [/<title>[^<]*factory/i, /name="description" content="[^"]+"/, /og:title" content="[^"]*Turn your AI into a factory/, /twitter:title" content="[^"]*Turn your AI into a factory/, /og:image:alt" content="[^"]*Turn your AI into a factory/]) expect(html).toMatch(re);
    expect(body).toContain("N 33.6411 / W 117.9187");
    expect(body).toContain("ELEV 0030M");
    expect(body).toContain("<span>EAST</span>");
    expect(body).not.toContain("SECTOR 07");
  });

  test("hero factory canvas", () => {
    const c = body.match(/<canvas[^>]*id="factory"[^>]*>/)?.[0] ?? "";
    expect(c).toContain('role="img"');
    expect(c).toMatch(/aria-label="[^"]*conveyor[^"]*"/i);
    expect(body.indexOf('id="factory"')).toBeLessThan(body.indexOf('id="problem"'));
    const js = readFileSync(join(SITE, "atmos.js"), "utf8");
    for (const g of ["PLAN", "BUILD", "CHECK", "SHIP", "APPROVED"]) expect(js).toContain(`"${g}"`);
    expect(js).toContain("document.hidden");
  });

  test("hero factory runs several cubes concurrently", () => {
    const js = readFileSync(join(SITE, "atmos.js"), "utf8");
    const g = globalThis as unknown as { __efFactory?: unknown };
    delete g.__efFactory;
    const fakeDoc = { getElementById: () => null, hidden: false };
    new Function("document", js)(fakeDoc);
    type Cube = { on: boolean; x: number; lane: number };
    type Line = { cubes: Cube[]; shipped: number; rejected: number; SP: number; CAP: number };
    const api = g.__efFactory as { createLine: (rng: () => number) => Line; step: (l: Line, dt: number) => void };
    expect(typeof api?.createLine).toBe("function");
    let s = 42;
    const rng = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const line = api.createLine(rng);
    let maxActive = 0;
    for (let i = 0; i < 60 * 90; i++) {
      api.step(line, 1 / 60);
      const act = line.cubes.filter((c) => c.on);
      maxActive = Math.max(maxActive, act.length);
      expect(act.length).toBeLessThanOrEqual(line.CAP);
      for (const a of act) for (const b of act) if (a !== b && a.lane === b.lane) expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(line.SP - 1e-6);
    }
    expect(line.CAP).toBeLessThanOrEqual(8);
    expect(maxActive).toBeGreaterThanOrEqual(4);
    expect(line.rejected).toBeGreaterThanOrEqual(1);
    expect(line.shipped).toBeGreaterThanOrEqual(1);
    delete g.__efFactory;
  });

  test("hero factory cubes never overlap on screen, across lanes", () => {
    const js = readFileSync(join(SITE, "atmos.js"), "utf8");
    const g = globalThis as unknown as { __efFactory?: unknown };
    delete g.__efFactory;
    new Function("document", js)({ getElementById: () => null, hidden: false });
    type Cube = { on: boolean; x: number; lane: number };
    type Line = { cubes: Cube[]; rejected: number };
    const api = g.__efFactory as {
      createLine: (rng: () => number) => Line;
      step: (l: Line, dt: number) => void;
      screenOf: (c: Cube) => [number, number];
      CUBE_PX: number;
    };
    const W = api.CUBE_PX, H = W / Math.cos(Math.PI / 6) / 2 + 12.5; // diamond height + one unit of z
    for (const seed of [1, 7, 42, 1234]) {
      let s = seed;
      const rng = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
      const line = api.createLine(rng);
      let cross = 0;
      for (let i = 0; i < 60 * 120; i++) {
        api.step(line, 1 / 60);
        const act = line.cubes.filter((c) => c.on);
        for (let a = 0; a < act.length; a++) for (let b = a + 1; b < act.length; b++) {
          const ca = act[a]!, cb = act[b]!;
          const [ax, ay] = api.screenOf(ca), [bx, by] = api.screenOf(cb);
          if (ca.lane !== cb.lane) cross++;
          expect(Math.hypot(ax - bx, ay - by)).toBeGreaterThanOrEqual(W);
          expect(Math.abs(ax - bx) < W && Math.abs(ay - by) < H).toBe(false);
        }
      }
      expect(line.rejected).toBeGreaterThanOrEqual(1);
      expect(cross).toBeGreaterThan(0);
    }
    delete g.__efFactory;
  });

  test("problem: four sharp cards", () => {
    const sec = body.slice(body.indexOf('id="problem"'), body.indexOf('id="line"'));
    const cards = sec.match(/<li[^>]*><h3>[^<]+<\/h3><p>[^<]+<\/p><\/li>/g) ?? [];
    expect(cards.length).toBe(4);
    for (const re of [/back-and-forth|round and round/i, /subject|topic/i, /plan/i, /grades its own|own work/i]) expect(sec).toMatch(re);
  });

  test("factory diagnostics show exact snapshot values", () => {
    expect(body).toContain("+ FACTORY DIAGNOSTICS");
    expect(body).toContain("Snapshot from our own factory");
    const rows: [string, string][] = [["Plans reviewed", "74"], ["Plans approved", "45"], ["Checks passed", "54"], ["Sent back", "52"], ["Released", "32"]];
    for (const [l, v] of rows) {
      const re = new RegExp(`<dt>${l}</dt>\\s*<dd><span data-value="(\\d+)">(\\d+)</span></dd>`, "i");
      const m = body.match(re);
      expect(m?.[1]).toBe(v);
      expect(m?.[2]).toBe(v);
    }
    expect(body).toMatch(/<dt>Model family split<\/dt>\s*<dd><span>OK<\/span><\/dd>/i);
    expect(body).toMatch(/different AI families/);
    expect(body).toMatch(/<dt>First-pass rate<\/dt>\s*<dd><span data-value="13">13<\/span> \/ 101<\/dd>/i);
    expect(body).not.toMatch(/data-amp|data-base|Heart rate|Neural sync/);
  });

  test("CTAs say coming soon, nothing links to /start", () => {
    expect(html).not.toContain('href="/start"');
    expect((body.match(/Coming soon/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(body).not.toContain("Start your factory");
  });

  test("footer drops license", () => {
    for (const f of ["index.html", "404.html"]) {
      const h = readFileSync(join(SITE, f), "utf8");
      expect(h).not.toMatch(/MIT licensed/);
      expect(h).toContain("Everything Factory · Built by its own factory");
    }
  });

  test("motion layer present", () => {
    for (const re of [/\.js \.rv[^{]*\{[^}]*letter-spacing/, /scaleX\(0\)/, /\.feat:hover[^{]*\{[^}]*translateY/, /\.decisions div:hover/, /@keyframes sweep/, /@keyframes focus/]) expect(css).toMatch(re);
  });

  test("hero telemetry is factual", () => {
    for (const s of ["SYNC 98", "LUMEN", "T+00"]) expect(html).not.toContain(s);
    for (const s of ["4 STATIONS", "2 AI FAMILIES", "1 YES TO SHIP"]) expect(html).toContain(`<span>${s}</span>`);
  });

  test("404 telemetry matches hero", () => {
    const nf = readFileSync(join(SITE, "404.html"), "utf8");
    expect(nf).toContain("N 33.6411 / W 117.9187");
    expect(nf).not.toContain("SECTOR");
    expect(nf).toContain("ERR 404");
    expect(nf).toContain('href="/"');
  });
});
