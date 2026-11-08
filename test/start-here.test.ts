import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkCtx, cli } from "./helpers";
import { COMMANDS } from "../src/commands/registry";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(ROOT, "site", "start.md");
const DRAFT_TEMPLATE = join(ROOT, "templates", "draft.example.yaml");
const CHECK_TEMPLATE = join(ROOT, "templates", "check-nonempty.ts");

const read = (p: string) => readFileSync(p, "utf8");
const refBlock = (md: string) => {
  const m = /<!-- BEGIN GENERATED REFERENCE -->\n([\s\S]*?)\n<!-- END GENERATED REFERENCE -->/.exec(md);
  return m?.[1] ?? "";
};

describe("START-HERE", () => {
  test("AC-1: title is line 1, required section order, and generated reference is last", () => {
    const md = read(START);
    expect(md.split("\n")[0]).toBe("# START HERE");
    expect(readFileSync(SITE_START)).toEqual(readFileSync(START));

    const iDetect = md.indexOf("## 1) Detect");
    const iDesktop = md.indexOf("## 2) Desktop path (install)");
    const iInterview = md.indexOf("## 3) Interview");
    const iImport = md.indexOf("## 4) Import");
    const iBuild = md.indexOf("## 5) Build");
    const iFiles = md.indexOf("## 6) Files path");
    const iRef = md.indexOf("## Appendix: CLI reference (generated)");
    expect(iDetect).toBeGreaterThan(-1);
    expect(iDesktop).toBeGreaterThan(iDetect);
    expect(iInterview).toBeGreaterThan(iDesktop);
    expect(iImport).toBeGreaterThan(iInterview);
    expect(iBuild).toBeGreaterThan(iImport);
    expect(iFiles).toBeGreaterThan(iBuild);
    expect(iRef).toBeGreaterThan(iBuild);
    expect(iRef).toBeGreaterThan(iFiles);
  });

  test("AC-2: `efk guide --draft-template` equals embedded draft template and validates", async () => {
    const r = await cli(mkCtx(), "guide", "--draft-template");
    expect(r.code).toBe(0);
    expect(r.out).toBe(read(DRAFT_TEMPLATE));

    const ctx = mkCtx();
    const p = join(ctx.root, "draft.yaml");
    writeFileSync(p, r.out);
    const v = await cli(ctx, "validate", p);
    expect(v.code).toBe(0);
    expect(v.out).toBe('{"ok":true}\n');
  });

  test("AC-3: `efk guide --check-template` equals template and script returns 1/0 for empty/non-empty", async () => {
    const r = await cli(mkCtx(), "guide", "--check-template");
    expect(r.code).toBe(0);
    expect(r.out).toBe(read(CHECK_TEMPLATE));

    const dir = mkdtempSync(join(tmpdir(), "efk-check-template-"));
    try {
      const script = join(dir, "check-nonempty.ts");
      const empty = join(dir, "empty.txt");
      const full = join(dir, "full.txt");
      writeFileSync(script, r.out);
      writeFileSync(empty, "");
      writeFileSync(full, "x");

      expect(spawnSync("bun", [script, empty], { encoding: "utf8" }).status).toBe(1);
      expect(spawnSync("bun", [script, full], { encoding: "utf8" }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC-4: START-HERE has no repo paths outside install step 3", () => {
    const md = read(START);
    expect(md).not.toContain("templates/");
    expect(md).not.toContain("examples/");
    expect(md.split("<checkout>").length - 1).toBe(1);
  });

  test("AC-5: COMMANDS registry and generated reference include guide template flags", async () => {
    const guideSpec = COMMANDS.find((c) => c.verb === "guide");
    expect(guideSpec?.flags).toContain("--draft-template");
    expect(guideSpec?.flags).toContain("--check-template");

    const r = await cli(mkCtx(), "guide", "--reference");
    expect(r.code).toBe(0);
    expect(refBlock(read(START))).toBe(r.out.trimEnd());
  });
});
