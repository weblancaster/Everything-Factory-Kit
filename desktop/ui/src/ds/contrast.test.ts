import { beforeEach, describe, expect, test } from "bun:test";
import { coreTokens, darkTokens, themeTokens } from "./css";

type RGBA = [number, number, number, number];
let vars = new Map([...coreTokens(), ...themeTokens()]);

function resolve(v: string, depth = 0): string {
  if (depth > 10) throw new Error(`var cycle: ${v}`);
  return v.replace(/var\(--([a-z0-9-]+)\)/g, (_, n) => {
    const x = vars.get(n);
    if (x === undefined) throw new Error(`unknown token --${n}`);
    return resolve(x, depth + 1);
  });
}

function parse(raw: string): RGBA {
  const v = resolve(raw).trim();
  if (v === "transparent") return [0, 0, 0, 0];
  let m = v.match(/^#([0-9a-f]{6})$/i);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16)).concat(1) as RGBA;
  m = v.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const p = m[1].split(",").map((s) => parseFloat(s));
    return [p[0], p[1], p[2], p[3] ?? 1];
  }
  m = v.match(/^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*transparent\)$/);
  if (m) {
    const c = parse(m[1]);
    return [c[0], c[1], c[2], c[3] * (Number(m[2]) / 100)];
  }
  throw new Error(`cannot parse colour ${v}`);
}

const over = (fg: RGBA, bg: RGBA): RGBA => {
  const a = fg[3];
  return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1) as RGBA;
};

function lum([r, g, b]: RGBA): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Contrast of token `fg` on token/colour `bg` sitting on surface `base`. */
export function contrast(fg: string, bg: string, base = "card"): number {
  const surface = over(parse(`var(--${bg})`), parse(`var(--${base})`));
  const f = over(parse(`var(--${fg})`), surface);
  const [a, b] = [lum(f), lum(surface)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

const SURFACES = ["canvas", "panel", "card"];
const TEXT = ["ink", "ink-2", "accent-ink", "accent-2-ink", "running-ink", "ok-ink", "warn-ink", "bad-ink", "human-ink"];

function useTheme(theme: "light" | "dark") {
  vars = new Map([...coreTokens(), ...themeTokens()]);
  if (theme === "dark") for (const [k, v] of darkTokens()) vars.set(k, v);
}

test("AC-1: every dark override exists in light", () => {
  const light = themeTokens();
  const dark = darkTokens();
  expect(dark.size).toBeGreaterThan(10);
  expect([...dark.keys()].filter((k) => !light.has(k))).toEqual([]);
});

for (const theme of ["light", "dark"] as const) {
  describe(theme, () => {
    beforeEach(() => useTheme(theme));
    for (const s of SURFACES) {
      for (const fg of TEXT) {
        test(`text ${fg} on ${s} >= 4.5`, () => expect(contrast(fg, s)).toBeGreaterThanOrEqual(4.5));
      }
      for (const fg of ["line-strong", "focus"]) {
        test(`UI ${fg} on ${s} >= 3`, () => expect(contrast(fg, s)).toBeGreaterThanOrEqual(3));
      }
      for (const hue of ["ok", "warn", "bad", "running", "human", "accent", "accent-2"]) {
        test(`${hue}-ink on ${hue}-fill over ${s} >= 4.5`, () =>
          expect(contrast(`${hue}-ink`, `${hue}-fill`, s)).toBeGreaterThanOrEqual(4.5));
      }
      test(`muted ink-2 on running/ok lane fills over ${s} >= 4.5`, () => {
        expect(contrast("ink-2", "running-fill", s)).toBeGreaterThanOrEqual(4.5);
        expect(contrast("ink-2", "ok-fill", s)).toBeGreaterThanOrEqual(4.5);
      });
      test(`destructive buttons: card on bad-ink, bad-ink outline label, focus ring over ${s}`, () => {
        expect(contrast("card", "bad-ink", s)).toBeGreaterThanOrEqual(4.5);
        expect(contrast("bad-ink", s)).toBeGreaterThanOrEqual(4.5);
        expect(contrast("focus", s)).toBeGreaterThanOrEqual(3);
      });
      test(`ink on glass over ${s} >= 4.5`, () => expect(contrast("ink", "glass", s)).toBeGreaterThanOrEqual(4.5));
    }

  });
}

beforeEach(() => useTheme("light"));

test("ink on solid amber / periwinkle fills, white on bad-ink", () => {
  expect(contrast("ink", "amber")).toBeGreaterThanOrEqual(4.5);
  expect(contrast("ink", "accent-2")).toBeGreaterThanOrEqual(4.5);
  expect(contrast("card", "bad-ink")).toBeGreaterThanOrEqual(4.5);
});

test("table spot values match the plan (2dp)", () => {
  expect(contrast("ink", "canvas").toFixed(2)).toBe("13.73");
  expect(contrast("ok-ink", "ok-fill", "canvas").toFixed(2)).toBe("4.73");
  expect(contrast("accent-2", "card").toFixed(2)).toBe("3.06");
});

test("amber and periwinkle fail as text (why D10/T7 exists)", () => {
  for (const s of SURFACES) {
    expect(contrast("amber", s)).toBeLessThan(4.5);
    expect(contrast("accent-2", s)).toBeLessThan(4.5);
  }
});
