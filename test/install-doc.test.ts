import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const INSTALL = join(ROOT, "INSTALL-FOR-AI.md");
const SITE_INSTALL = join(ROOT, "site", "install.md");
const read = (p: string) => readFileSync(p, "utf8");

describe("INSTALL-FOR-AI", () => {
  test("AC-2 required strings are present", () => {
    const doc = read(INSTALL);
    for (const s of [
      "efk-darwin-arm64",
      "efk-darwin-x64",
      "efk-linux-x64",
      "efk-linux-arm64",
      "efk-windows-x64.exe",
      "curl -fsSL -o",
      "-ErrorAction Stop",
      "EFK downloads are coming soon. I'll let you know when it's ready.",
      "approval: chat",
      "--by-chat --quote",
      "efk next",
      "efk submit",
      "Never write secrets to files.",
      "Never install other software",
      "Never use sudo or admin privileges.",
    ]) expect(doc).toContain(s);
  });

  test("AC-3 no developer bootstrap commands", () => {
    const doc = read(INSTALL);
    const banned = [
      /git clone/i,
      /\bbun install\b/i,
      /\bnpm\b/i,
      /\bbrew\b/i,
      /\bapt(-get)?\b/i,
      /\bwinget\b/i,
    ];
    for (const re of banned) expect(doc).not.toMatch(re);
  });

  test("AC-4 site/install.md is a byte copy", () => {
    expect(readFileSync(SITE_INSTALL)).toEqual(readFileSync(INSTALL));
  });
});
