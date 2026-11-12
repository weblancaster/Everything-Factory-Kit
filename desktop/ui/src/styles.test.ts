import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function walkCss(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCss(p));
    if (entry.isFile() && entry.name.endsWith(".css")) out.push(p);
  }
  return out;
}

test("AC-7: desktop CSS has no hex/rgb/hsl literals (excluding tokens.css)", () => {
  const root = join(import.meta.dir, "..");
  const cssFiles = walkCss(root).filter((p) => !p.endsWith("tokens.css"));
  const colorLiteral = /(#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\()/;

  for (const file of cssFiles) {
    const css = readFileSync(file, "utf8");
    expect(colorLiteral.test(css)).toBe(false);
  }
});
