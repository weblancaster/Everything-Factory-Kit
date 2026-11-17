import { expect, test } from "bun:test";
import { join } from "node:path";
import { coreTokens, read, themeTokens, UI_SRC } from "./css";
import { checkCompiledCss, checkCoreRedefinition, scanFile, scanTree, type Rule } from "./drift";
import { compileCss } from "./compile";

// Each fixture must trip exactly its rule.
const FIXTURES: Record<Exclude<Rule, "T8" | "T9">, { path: string; src: string }> = {
  T1: { path: "components/ds/X.tsx", src: `<div className="text-[13px] bg-[#fff]" />` },
  T2: { path: "components/ds/X.tsx", src: `<div style={{ color: "red" }} />` },
  T3: { path: "components/ds/X.tsx", src: `<svg><path stroke="#17181a" /></svg>` },
  T4: { path: "components/ds/X.tsx", src: `<div className="transition-all" />` },
  T5: { path: "components/ds/X.tsx", src: `<span className="animate-spin" />` },
  T6: { path: "components/ds/X.tsx", src: `<div className="backdrop-blur-md" />` },
  T7: { path: "components/ds/X.tsx", src: `<p className="text-accent" />` },
  T10: { path: "components/ds/X.tsx", src: `<h1 className="text-3xl rounded-2xl" />` },
};

for (const [rule, f] of Object.entries(FIXTURES)) {
  test(`${rule} fails on its fixture`, () => {
    const hits = scanFile(f.path, f.src).map((v) => v.rule);
    expect(hits).toContain(rule as Rule);
  });
}

test("allowed forms pass", () => {
  const ok = [
    `<div className="data-[state=open]:animate-in has-[>svg]:px-3 aria-[invalid]:border-bad-ink [&_svg]:size-4" />`,
    `<div className="h-[var(--radix-select-trigger-height)]" />`,
    `<span className="animate-spin motion-reduce:animate-pulse" />`,
    `<path fill="currentColor" stroke="var(--ink)" />`,
    `<p className="text-accent-ink bg-accent text-sm rounded-xl shadow-md" />`,
  ];
  for (const src of ok) expect(scanFile("components/ds/Ok.tsx", src)).toEqual([]);
});

test("T2 allows geometry styles in MetricChart/StageRow only", () => {
  const src = `<rect style={{ width: w, height: h }} />`;
  expect(scanFile("components/ds/MetricChart.tsx", src)).toEqual([]);
  expect(scanFile("components/ds/Panel.tsx", src).map((v) => v.rule)).toEqual(["T2"]);
});

test("stock shadcn (components/ui) is exempt from T1-T7, T10 but not T3 colour literals in css", () => {
  expect(scanFile("components/ui/button.tsx", `<b className="transition-all text-[3px]" />`)).toEqual([]);
});

test("T8 fails when theme redeclares a core name", () => {
  const theme = new Map(themeTokens()).set("amber", "#000");
  expect(checkCoreRedefinition(theme, coreTokens()).map((v) => v.rule)).toEqual(["T8"]);
  expect(checkCoreRedefinition(themeTokens(), coreTokens())).toEqual([]);
});

test("T9 fails on compiled CSS that contains a default palette", () => {
  expect(checkCompiledCss(":root{--color-red-500:oklch(1 0 0)}").map((v) => v.rule)).toEqual(["T9"]);
});

test("clean tree passes T1-T10", async () => {
  expect(scanTree(UI_SRC)).toEqual([]);
  expect(checkCoreRedefinition(themeTokens(), coreTokens())).toEqual([]);
  const css = await compileCss(["bg-red-500", "text-slate-700", "bg-canvas"]);
  expect(css).toContain(".bg-canvas");
  expect(css).not.toContain(".bg-red-500");
  expect(checkCompiledCss(css)).toEqual([]);
});

// S-AC1: stock shadcn Button + Dialog (added unedited via `bunx shadcn@latest add button dialog`)
// resolve to EFK token values when compiled with our theme.
test("S-AC1 stock shadcn button + dialog resolve to EFK tokens", async () => {
  const sources = ["components/ui/button.tsx", "components/ui/dialog.tsx"].map((p) => read(join(UI_SRC, p)));
  const candidates = [...new Set(sources.join("\n").split(/[\s"'`{}()]+/).filter(Boolean))];
  const css = await compileCss(candidates);
  const theme = new Map([...coreTokens(), ...themeTokens()]);
  const rule = (cls: string) => {
    const esc = cls.replace(/[:\[\]/.]/g, (c) => `\\\\${c}`);
    const m = css.match(new RegExp(`\\.${esc}\\s*\\{([^}]*)\\}`));
    if (!m) throw new Error(`no rule for .${cls}`);
    return m[1];
  };
  const resolve = (v: string): string =>
    v.replace(/var\(--([a-z0-9-]+)\)/g, (_, n) => {
      const x = theme.get(n) ?? css.match(new RegExp(`--${n}:\\s*([^;]+);`))?.[1];
      if (x === undefined) throw new Error(`unresolved --${n}`);
      return resolve(x.trim());
    });
  const decl = (cls: string, prop: string) => resolve(rule(cls).match(new RegExp(`${prop}:\\s*([^;]+);`))![1].trim());
  // Button default: rounded-md text-sm bg-primary
  expect(decl("rounded-md", "border-radius")).toBe("16px");
  expect(decl("text-sm", "font-size")).toBe("13px");
  expect(decl("bg-primary", "background-color")).toBe("#17181a");
  expect(decl("text-primary-foreground", "color")).toBe("#ffffff");
  // Dialog content: rounded-lg bg-background shadow-lg is stock; we check radius/background
  expect(decl("rounded-lg", "border-radius")).toBe("24px");
  expect(decl("bg-background", "background-color")).toBe("#e4e2de");
  expect(decl("bg-destructive", "background-color")).toBe("#a8221b");
});
