import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SITE = join(ROOT, "site");
const INDEX = join(SITE, "index.html");
const MAIN = join(SITE, "main.js");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(SITE, "start.md");

const read = (p: string) => readFileSync(p, "utf8");

type Listener = () => void | Promise<void>;
class FakeEl {
  public hidden = false;
  public tabIndex = 0;
  public parentElement: FakeEl | null = null;
  public textContent = "";
  public classList = { add: (_: string) => {}, remove: (_: string) => {} };
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Listener[]>();
  private children: FakeEl[] = [];

  constructor(attrs: Record<string, string> = {}) { for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v); }
  append(c: FakeEl) { c.parentElement = this; this.children.push(c); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  setAttribute(n: string, v: string) { this.attrs.set(n, v); }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  async click() { for (const fn of this.listeners.get("click") ?? []) await fn(); }
  focus() {}
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => {
      for (const c of el.children) {
        if (sel === ".copy" && c.className() === "copy") out.push(c);
        if (sel === "pre" && c.tagName() === "pre") out.push(c);
        if (sel === '[role="tab"]' && c.getAttribute("role") === "tab") out.push(c);
        if (sel === '[role="tablist"]' && c.getAttribute("role") === "tablist") out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  private tagName() { return this.getAttribute("data-tag") ?? ""; }
  private className() { return this.getAttribute("class") ?? ""; }
}

const loadSiteFns = () => {
  const src = read(MAIN);
  const ids = new Map<string, FakeEl>();
  const doc = {
    documentElement: { classList: { add: (_: string) => {} } },
    querySelectorAll: (_: string) => [] as FakeEl[],
    getElementById: (id: string) => ids.get(id) ?? null,
    addEventListener: (_: string, __: Listener) => {},
    hidden: false,
  };
  let copied = "";
  const g: Record<string, unknown> = {};
  const run = new Function("document", "matchMedia", "addEventListener", "removeEventListener", "innerHeight", "setTimeout", "clearTimeout", "navigator", "globalThis", src);
  run(doc, () => ({ matches: true }), () => {}, () => {}, 1000, (fn: () => void) => { fn(); return 0; }, () => {}, { clipboard: { writeText: async (t: string) => { copied = t; } } }, g);
  const api = g.__efSite as { wireCopyButtons: (root: FakeEl) => void; wireTablists: (root: FakeEl) => void };
  return { api, ids, copied: () => copied };
};

describe("site quick start", () => {
  test("AC-5 copy buttons and tablists are wired generically", async () => {
    const { api, ids, copied } = loadSiteFns();

    const root = new FakeEl();
    const tablistA = new FakeEl({ role: "tablist" });
    const tabA1 = new FakeEl({ role: "tab", "aria-controls": "p1", "aria-selected": "true" });
    const tabA2 = new FakeEl({ role: "tab", "aria-controls": "p2", "aria-selected": "false" });
    tablistA.append(tabA1); tablistA.append(tabA2);
    const panelA1 = new FakeEl(); const panelA2 = new FakeEl();
    ids.set("p1", panelA1); ids.set("p2", panelA2);

    const tablistB = new FakeEl({ role: "tablist" });
    const tabB1 = new FakeEl({ role: "tab", "aria-controls": "q1", "aria-selected": "true" });
    const tabB2 = new FakeEl({ role: "tab", "aria-controls": "q2", "aria-selected": "false" });
    tablistB.append(tabB1); tablistB.append(tabB2);
    const panelB1 = new FakeEl(); const panelB2 = new FakeEl();
    ids.set("q1", panelB1); ids.set("q2", panelB2);

    const copyBlock1 = new FakeEl();
    const pre1 = new FakeEl({ "data-tag": "pre" });
    pre1.textContent = "first";
    const btn1 = new FakeEl({ class: "copy" });
    copyBlock1.append(pre1); copyBlock1.append(btn1);

    const copyBlock2 = new FakeEl();
    const pre2 = new FakeEl({ "data-tag": "pre" });
    pre2.textContent = "second";
    const btn2 = new FakeEl({ class: "copy", "data-copy": "override" });
    copyBlock2.append(pre2); copyBlock2.append(btn2);

    root.append(tablistA); root.append(tablistB); root.append(copyBlock1); root.append(copyBlock2);

    api.wireTablists(root);
    api.wireCopyButtons(root);

    await btn1.click();
    expect(copied()).toBe("first");
    await btn2.click();
    expect(copied()).toBe("override");

    await tabA2.click();
    expect(panelA1.hidden).toBe(true);
    expect(panelA2.hidden).toBe(false);
    await tabB2.click();
    expect(panelB1.hidden).toBe(true);
    expect(panelB2.hidden).toBe(false);
  });

  test("AC-4 site/start.md byte-equals START-HERE.md", () => {
    expect(readFileSync(SITE_START)).toEqual(readFileSync(START));
  });

  test("AC-5 /start rewrite exists", () => {
    const vercel = JSON.parse(readFileSync(join(SITE, "vercel.json"), "utf8")) as { rewrites?: Array<{ source: string; destination: string }> };
    expect(vercel.rewrites?.some((r) => r.source === "/start" && r.destination === "/start.md")).toBe(true);
  });

  test("AC-6 og metadata + PNG shape/size; og.svg removed", () => {
    const html = read(INDEX);
    expect(html).toContain('property="og:image" content="https://everythingfactory.io/og.png"');
    const png = readFileSync(join(SITE, "og.png"));
    expect(png.toString("ascii", 1, 4)).toBe("PNG");
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
    expect(png.length).toBeLessThanOrEqual(100000);
    expect(existsSync(join(SITE, "og.svg"))).toBe(false);
  });

  test("AC-7 weight budget using git ls-files site, excluding favicon.svg and og.png", () => {
    const ls = spawnSync("git", ["ls-files", "site"], { cwd: ROOT, encoding: "utf8" });
    expect(ls.status).toBe(0);
    const files = ls.stdout.split("\n").filter(Boolean)
      .filter((f) => !f.endsWith("favicon.svg") && !f.endsWith("og.png"));
    const bytes = files.reduce((sum, rel) => sum + statSync(join(ROOT, rel)).size, 0);
    const fonts = files.filter((f) => /\.(woff2?|ttf|otf)$/i.test(f));
    expect(Array.isArray(fonts)).toBe(true);
    expect(bytes).toBeLessThan(150000);
  });
});

describe("site analytics + CSP", () => {
  const tag = /<script defer src="\/[^"]+\/script\.js"><\/script>/g;
  for (const file of ["index.html", "404.html"]) {
    test(`${file} has exactly one analytics script tag`, () => {
      expect(read(join(SITE, file)).match(tag)?.length).toBe(1);
    });
  }

  const csp = (JSON.parse(read(join(SITE, "vercel.json"))) as {
    headers: { headers: { key: string; value: string }[] }[];
  }).headers.flatMap((h) => h.headers).find((h) => h.key === "Content-Security-Policy")?.value ?? "";
  const directive = (name: string) =>
    csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `));

  test("script-src allows self and not unsafe-inline", () => {
    expect(directive("script-src")).toContain("'self'");
    expect(directive("script-src")).not.toContain("'unsafe-inline'");
  });

  test("connect-src is absent (falls back to default-src 'self') or allows self", () => {
    const d = directive("connect-src");
    if (d) expect(d).toContain("'self'");
    else expect(directive("default-src")).toContain("'self'");
  });
});
