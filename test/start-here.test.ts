import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mkCtx, cli } from "./helpers";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(ROOT, "site", "start.md");

const read = (p: string) => readFileSync(p, "utf8");
const refBlock = (md: string) => {
  const m = /<!-- BEGIN GENERATED REFERENCE -->\n([\s\S]*?)\n<!-- END GENERATED REFERENCE -->/.exec(md);
  return m?.[1] ?? "";
};

function stripCodeSpans(s: string): string {
  return s.replace(/`[^`]*`/g, "");
}

describe("START-HERE", () => {
  test("AC-1: START-HERE is single source and site copy is synced", () => {
    expect(readFileSync(SITE_START)).toEqual(readFileSync(START));
  });

  test("AC-2: reference block equals `efk guide --reference`", async () => {
    const r = await cli(mkCtx(), "guide", "--reference");
    expect(r.code).toBe(0);
    expect(refBlock(read(START))).toBe(r.out.trimEnd());
  });

  test("AC-3: no banned jargon outside reference block", () => {
    const md = read(START);
    const stripped = stripCodeSpans(md.replace(/<!-- BEGIN GENERATED REFERENCE -->[\s\S]*<!-- END GENERATED REFERENCE -->/, ""));
    const banned = ["YAML", "L2", "rubric", "harness", "adapter", "env allowlist", "state_version"];
    for (const word of banned) expect(stripped).not.toMatch(new RegExp(`\\b${word}\\b`));
  });

  test("AC-4: every source error code appears in START-HERE reference", () => {
    const srcFiles = readdirSync(join(ROOT, "src"), { recursive: true }).filter((p) => String(p).endsWith(".ts"));
    const found = new Set<string>();
    for (const rel of srcFiles) {
      const body = read(join(ROOT, "src", String(rel)));
      for (const m of body.matchAll(/new EfkError\("([A-Z0-9_]+)"/g)) found.add(m[1]!);
      for (const m of body.matchAll(/bad\("([A-Z0-9_]+)"/g)) found.add(m[1]!);
      for (const m of body.matchAll(/error_code:\s*"([A-Z0-9_]+)"/g)) found.add(m[1]!);
    }
    const start = read(START);
    for (const code of found) expect(start).toContain(`\`${code}\``);
  });

  test("AC-5: privacy lines are present", () => {
    const md = read(START);
    expect(md).toContain("Read only after a yes per source.");
    expect(md).toContain("Store only workflow step descriptions, never message bodies, contacts, addresses, amounts or credentials.");
  });
});
