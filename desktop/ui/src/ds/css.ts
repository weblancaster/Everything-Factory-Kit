// Tiny CSS custom-property parser used by the design-system tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const DS_DIR = import.meta.dir;
export const UI_SRC = join(DS_DIR, "..");
export const REPO_ROOT = join(DS_DIR, "../../../..");

export function read(path: string): string {
  return readFileSync(path, "utf8");
}

/** Declarations of the first `:root{…}` block that is NOT inside an @media rule. */
export function rootDecls(css: string): Map<string, string> {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Map<string, string>();
  const re = /(@media[^{]*\{\s*)?:root\s*\{([^}]*)\}/g;
  for (const m of noComments.matchAll(re)) {
    if (m[1]) continue;
    for (const d of m[2].matchAll(/--([a-z0-9-]+)\s*:\s*([^;}]+)/g)) out.set(d[1], d[2].trim());
  }
  return out;
}

/** Declarations inside the prefers-reduced-motion media block. */
export function reducedDecls(css: string): Map<string, string> {
  const out = new Map<string, string>();
  const m = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:root\s*\{([^}]*)\}/);
  if (!m) return out;
  for (const d of m[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;}]+)/g)) out.set(d[1], d[2].trim());
  return out;
}

export function themeTokens(): Map<string, string> {
  return rootDecls(read(join(DS_DIR, "theme.css")));
}

export function coreTokens(): Map<string, string> {
  return rootDecls(read(join(REPO_ROOT, "design/tokens.css")));
}

/** Declarations of the `:root[data-theme="dark"]` override block. */
export function darkTokens(): Map<string, string> {
  const css = read(join(DS_DIR, "theme.css")).replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Map<string, string>();
  const m = css.match(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/);
  if (m) for (const d of m[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;}]+)/g)) out.set(d[1], d[2].trim());
  return out;
}
