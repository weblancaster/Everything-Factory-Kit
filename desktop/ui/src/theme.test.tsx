import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { renderToStaticMarkup as html } from "react-dom/server";
import { ThemeToggle } from "./components/shell/AppShell";
import { applyTheme, nextPreference, readPreference, writePreference } from "./theme";

function env(initial: Record<string, string> = {}, dark = false) {
  const data = { ...initial };
  const store = { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v) };
  const listeners = new Set<() => void>();
  const query = { matches: dark, addEventListener: (_: "change", cb: () => void) => void listeners.add(cb), removeEventListener: (_: "change", cb: () => void) => void listeners.delete(cb) };
  const attrs: Record<string, string> = {};
  const root = { setAttribute: (k: string, v: string) => void (attrs[k] = v) };
  return { data, store, query, root, attrs, listeners, flip: (d: boolean) => { query.matches = d; for (const l of [...listeners]) l(); } };
}

test("AC-3: no stored preference follows prefers-color-scheme and updates live", () => {
  const e = env({}, false);
  const off = applyTheme(readPreference(e.store), e);
  expect(e.attrs["data-theme"]).toBe("light");
  e.flip(true);
  expect(e.attrs["data-theme"]).toBe("dark");
  off();
  expect(e.listeners.size).toBe(0);
  e.flip(false);
  expect(e.attrs["data-theme"]).toBe("dark");
});

test("explicit preference ignores the OS", () => {
  const e = env({}, true);
  applyTheme("light", e);
  expect(e.attrs["data-theme"]).toBe("light");
  expect(e.listeners.size).toBe(0);
});

test("AC-4: cycle order and persisted key", () => {
  expect(nextPreference("system")).toBe("light");
  expect(nextPreference("light")).toBe("dark");
  expect(nextPreference("dark")).toBe("system");
  const e = env();
  writePreference("dark", e.store);
  expect(e.data["efk.theme"]).toBe("dark");
  expect(readPreference(e.store)).toBe("dark");
});

test("AC-4: toggle aria-label matches preference", () => {
  for (const [p, l] of [["system", "System"], ["light", "Light"], ["dark", "Dark"]] as const) {
    expect(html(<ThemeToggle preference={p} onCycle={() => undefined} />)).toContain(`aria-label="Theme: ${l}. Click to change."`);
  }
});

test("AC-5: unreadable storage or unknown value falls back to system", () => {
  expect(readPreference({ getItem: () => { throw new Error("blocked"); }, setItem: () => undefined })).toBe("system");
  expect(readPreference(env({ "efk.theme": "purple" }).store)).toBe("system");
  expect(readPreference(null)).toBe("system");
});

const boot = (() => {
  const m = /<script>([\s\S]*?)<\/script>/.exec(readFileSync(new URL("../index.html", import.meta.url), "utf8"));
  if (!m) throw new Error("no inline boot script");
  return m[1]!;
})();

function runBoot(g: { localStorage: unknown; matchMedia: unknown }) {
  const attrs: Record<string, string> = {};
  const document = { documentElement: { setAttribute: (k: string, v: string) => void (attrs[k] = v) } };
  new Function("document", "localStorage", "matchMedia", boot)(document, g.localStorage, g.matchMedia);
  return attrs["data-theme"];
}
const mm = (dark: boolean) => () => ({ matches: dark });
const ls = (v: string | null) => ({ getItem: () => v });

test("AC-5: boot script applies stored preference before render", () => {
  expect(runBoot({ localStorage: ls("dark"), matchMedia: mm(false) })).toBe("dark");
  expect(runBoot({ localStorage: ls("light"), matchMedia: mm(true) })).toBe("light");
  expect(runBoot({ localStorage: ls(null), matchMedia: mm(true) })).toBe("dark");
  expect(runBoot({ localStorage: ls("bogus"), matchMedia: mm(false) })).toBe("light");
  expect(runBoot({ localStorage: { getItem: () => { throw new Error("x"); } }, matchMedia: mm(true) })).toBe("dark");
});

test("AC-5: boot script precedes the module entry", () => {
  const h = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  expect(h.indexOf("<script>")).toBeLessThan(h.indexOf("/src/main.tsx"));
});

test("AC-6: build CSS has a :focus-visible outline-solid rule", () => {
  let dir: string[];
  const base = new URL("../dist/assets/", import.meta.url);
  try { dir = readdirSync(base).filter((f) => f.endsWith(".css")); } catch { throw new Error("run make desktop-ui-bundle first"); }
  const css = dir.map((f) => readFileSync(new URL(f, base), "utf8")).join("\n");
  expect(css).toMatch(/focus-visible\\:outline-solid[^{]*\{[^}]*outline-style:\s*solid/);
});
