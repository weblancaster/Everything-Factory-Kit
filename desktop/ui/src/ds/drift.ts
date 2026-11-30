// Drift guard T1-T12 (plan: "Drift guard, revised for Tailwind").
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type Rule = "T1" | "T2" | "T3" | "T4" | "T5" | "T6" | "T7" | "T8" | "T9" | "T10" | "T11" | "T12";
export type Violation = { rule: Rule; file: string; match: string };

// Files not scanned: tests, the token sources, and this test tooling.
const EXCLUDE = [/\.test\.tsx?$/, /^ds\/theme\.css$/, /^styles\.css$/, /fixtures\.ts$/, /^ds\/(drift|compile|css)\.ts$/];
const GEOMETRY_STYLE = /(^|\/)(MetricChart|StageRow)\.tsx$/;
const LAYOUT = "width|height|top|left|right|bottom|margin|padding|gap|inset|size|spacing";

function classTokens(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/(?:className|class)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})|(?:cn|cva|clsx)\(([\s\S]*?)\)/g)) {
    const s = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    for (const str of s.matchAll(/["'`]([^"'`]*)["'`]/g)) out.push(...str[1].split(/\s+/));
    if (m[1] ?? m[2] ?? m[3]) out.push(...(m[1] ?? m[2] ?? m[3]).split(/\s+/));
  }
  return [...new Set(out.filter(Boolean))];
}

/** Bracketed value (not variant) containing a literal: #, number+unit, bare number. */
function arbitraryLiteral(tok: string): boolean {
  const base = tok.split(/:(?![^[]*\])/).pop()!; // drop variants like data-[state=open]:
  const m = base.match(/\[([^\]]*)\]/);
  if (!m) return false;
  const v = m[1];
  if (/^var\(--(radix|tw)-/.test(v)) return false;
  return /#|\d(px|rem|em|ms|s|%)|(^|[^\w-])-?\d*\.?\d+($|[^\w-])/.test(v);
}

export function scanFile(file: string, src: string, opts?: { reducedMotionOk?: boolean }): Violation[] {
  const v: Violation[] = [];
  const add = (rule: Rule, match: string) => v.push({ rule, file, match });
  const stock = file.startsWith("components/ui/");
  const ds = file.startsWith("components/ds/") || !file.startsWith("components/");

  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  if (!stock) {
    for (const m of code.matchAll(/<(input|select|textarea|table)\b|\brole\s*=\s*["'](tab|radio|tablist|radiogroup)["']/g)) add("T11", m[0]);
    const toks = classTokens(src);
    for (const t of toks) {
      if (arbitraryLiteral(t)) add("T1", t);
      if (t === "transition-all" || new RegExp(`^transition-\\[[^\\]]*(${LAYOUT})`).test(t)) add("T4", t);
      if (/(^|:)backdrop-blur/.test(t) && !/(^|\/)Glass/.test(file)) add("T6", t);
      if (/(^|:)text-(accent|accent-2|amber)$/.test(t)) add("T7", t);
      if (ds && /(^|:)(text-([2-9]xl)|rounded-([2-9]xl|full)|shadow-(lg|xl|2xl))$/.test(t)) add("T10", t);
    }
    for (const m of src.matchAll(/(?:className|class)\s*=\s*["'{`][^>]*/g)) {
      const el = m[0];
      if (/\banimate-spin\b/.test(el) && !/motion-reduce:animate-pulse/.test(el)) add("T5", "animate-spin");
      if (/\b(transition-transform|transition\b)/.test(el) && /\b(translate|scale|rotate)-/.test(el) && !/motion-reduce:/.test(el))
        add("T5", "transform transition");
    }
    if (/style=\{\{/.test(src)) {
      const ok = GEOMETRY_STYLE.test(file) &&
        [...src.matchAll(/style=\{\{([^}]*)\}\}/g)].every((s) =>
          s[1].split(",").every((p) => /^\s*(width|height|transform|d)\s*:/.test(p) || !p.trim()));
      if (!ok) add("T2", "style={{");
    }
    if (/@keyframes[^{]*\{[\s\S]*?\b(width|height|top|left|margin|padding|gap)\s*:/.test(src)) add("T4", "@keyframes layout");
  }
  // T12 and T5 (animate-in/out) apply to every scanned file, stock included.
  for (const t of classTokens(code)) {
    if (/(^|:)(bg|text|border|ring|fill|stroke|outline)-(white|black|(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d+)(\/\d+)?$/.test(t)) add("T12", t);
    if (stock && /(^|:)animate-(in|out)$/.test(t) && !(opts?.reducedMotionOk)) add("T5", t);
  }
  // T3 applies to every scanned file, stock included.
  const lit = src.match(/#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch)\(/);
  if (lit && !stock) add("T3", lit[0]);
  for (const m of src.matchAll(/\b(fill|stroke|stopColor|stop-color)\s*=\s*["{]([^"}]*)["}]/g)) {
    if (!/^(currentColor|none|var\(--[^)]+\)|url\(#[^)]+\))$/.test(m[2])) add("T3", m[0]);
  }
  return v;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// animate-in/out in components/ui/ is allowed only while styles.css disables it under reduced motion.
export function reducedMotionGuard(css: string): boolean {
  return [...css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g)].some((m) =>
    ["popover-content", "tabs-content", "dialog-content", "dialog-overlay"].every((slot) => new RegExp(`\\[data-slot="${slot}"\\][^{]*\\{[^}]*animation:\\s*none`).test(m[1])));
}

export function scanTree(root: string): Violation[] {
  const ok = reducedMotionGuard(readFileSync(join(root, "styles.css"), "utf8"));
  return walk(root)
    .map((p) => relative(root, p))
    .filter((r) => /\.(css|ts|tsx)$/.test(r) && !EXCLUDE.some((e) => e.test(r)))
    .flatMap((r) => scanFile(r, readFileSync(join(root, r), "utf8"), { reducedMotionOk: ok }));
}

export function checkCoreRedefinition(theme: Map<string, string>, core: Map<string, string>): Violation[] {
  return [...theme.keys()].filter((k) => core.has(k)).map((k) => ({ rule: "T8" as const, file: "ds/theme.css", match: `--${k}` }));
}

export function checkCompiledCss(css: string): Violation[] {
  const m = css.match(/--color-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d+/);
  return m ? [{ rule: "T9", file: "compiled.css", match: m[0] }] : [];
}
