import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(ROOT, "site", "start.md");

describe("START-HERE docs", () => {
  test("AC-1 start docs exist and are synced", () => {
    expect(readFileSync(SITE_START)).toEqual(readFileSync(START));
  });
});
