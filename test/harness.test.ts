import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REGISTERED_HARNESS_ADAPTERS } from "../src/harness/install";

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
};

test("AC-11 no approval path in harness sources or generated files", () => {
  const harnessSources = walk(join(import.meta.dir, "..", "src", "harness"));
  const forbiddenImport = /from\s+["'][^"']*(approve|release|unblock|reject)[^"']*["']/;
  for (const source of harnessSources) {
    const text = readFileSync(source, "utf8");
    expect(forbiddenImport.test(text)).toBe(false);
  }

  const root = mkdtempSync(join(tmpdir(), "efk-harness-ac11-"));
  const forbiddenLine = /\b(approve|release|unblock|reject|apply)\b.*--confirm\s+[0-9a-f]+/i;
  for (const adapter of REGISTERED_HARNESS_ADAPTERS) {
    for (const integration of adapter.integrations) {
      for (const file of integration.files(root)) {
        const lines = file.content.split("\n");
        for (const line of lines) {
          expect(forbiddenLine.test(line)).toBe(false);
        }
      }
    }
  }
});
