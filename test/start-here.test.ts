import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkCtx, cli, draft } from "./helpers";
import { COMMANDS } from "../src/commands/registry";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(ROOT, "site", "start.md");
const DRAFT_TEMPLATE = join(ROOT, "templates", "draft.example.yaml");
const CHECK_TEMPLATE = join(ROOT, "templates", "check-nonempty.ts");
const PLAN_TEMPLATE = join(ROOT, "templates", "plan.example.yaml");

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

  test("AC-3: `efk guide --check-template` equals template and mapping table includes exact check line", async () => {
    const r = await cli(mkCtx(), "guide", "--check-template");
    expect(r.code).toBe(0);
    expect(r.out).toBe(read(CHECK_TEMPLATE));

    const md = read(START);
    expect(md).toContain("save `efk guide --check-template` output to `checks/check-nonempty.ts` unchanged");
    expect(md).toContain("{ id: artifact-nonempty, kind: script, command: \"bun .factory/checks/check-nonempty.ts\", timeout_sec: 20, file: checks/check-nonempty.ts }");
  });

  test("AC-4: `efk guide --plan-template` equals plan template", async () => {
    const r = await cli(mkCtx(), "guide", "--plan-template");
    expect(r.code).toBe(0);
    expect(r.out).toBe(read(PLAN_TEMPLATE));
  });

  test("AC-4b: filled plan template is valid for `efk plan add` + `efk approve`", async () => {
    const ctx = mkCtx();
    const template = (await cli(ctx, "guide", "--plan-template")).out
      .replace("<plan-id>", "p1")
      .replace("<role>", "engineer")
      .replace("<what to do>", "ship one artifact")
      .replace("<check-id>", "tests-pass")
      .replace("<what good looks like>", "artifact is present");
    const path = join(ctx.root, "plan.yaml");
    writeFileSync(path, template);

    await cli(ctx, "init", "--from", draft(ctx));
    const add = await cli(ctx, "plan", "add", path);
    expect(add.code).toBe(0);
    const approve = await cli(ctx, "approve", "p1");
    expect(approve.code).toBe(0);
  });

  test("AC-5: START-HERE build step names plan-template and has no repo paths", () => {
    const md = read(START);
    expect(md).toContain("Run `efk guide --plan-template`");
    expect(md).not.toContain("templates/");
    expect(md).not.toContain("examples/");
    expect(md).not.toContain("test/");
    expect(md.split("<checkout>").length - 1).toBe(1);
  });

  test("AC-1: START-HERE includes harness-safe audit_cmd setup before skills suggest", () => {
    const md = read(START);
    const iAudit = md.indexOf("Before any skills command, set `skills.audit_cmd`");
    const iSuggest = md.indexOf("For each PRODUCE role, run `efk skills suggest --role <id>`");
    expect(iAudit).toBeGreaterThan(-1);
    expect(iSuggest).toBeGreaterThan(iAudit);
    expect(md).toContain("pi -p --no-tools --no-session --model {model}");
    expect(md).toContain("claude -p --tools \"\" --model {model}");
  });

  test("AC-2: skills step stops on SKILL_AUDIT_UNAVAILABLE and forbids non-efk skill routes", () => {
    const md = read(START);
    expect(md).toContain("SKILL_AUDIT_UNAVAILABLE");
    expect(md).toContain("stop the skills step immediately (do not retry per skill)");
    expect(md).toContain("Never read a skill by any other route");
    expect(md).toContain("no curl, browser, gh api, or raw.githubusercontent");
    expect(md).toContain("only `efk skills show` after a pass");
  });

  test("AC-6: COMMANDS registry and generated reference include guide template flags", async () => {
    const guideSpec = COMMANDS.find((c) => c.verb === "guide");
    expect(guideSpec?.flags).toContain("--draft-template");
    expect(guideSpec?.flags).toContain("--check-template");
    expect(guideSpec?.flags).toContain("--plan-template");

    const r = await cli(mkCtx(), "guide", "--reference");
    expect(r.code).toBe(0);
    expect(refBlock(read(START))).toBe(r.out.trimEnd());
  });

  test("v2: interview sub-bullets and import format in START-HERE", () => {
    const md = read(START);
    expect(md).toContain("What inputs does this workflow need?");
    expect(md).toContain("What tools do you use?");
    expect(md).toContain("What decision rules do you follow");
    expect(md).toContain("What exceptions come up and how do you handle them?");
    expect(md).toContain("What does good look like (the quality bar)?");
    expect(md).toContain("Can you describe one good and one bad example");
    expect(md).toContain("What approval points exist before shipping?");
    expect(md).toContain("What is the cadence (daily, weekly, per event)?");
    expect(md).toContain("Inputs: <comma-separated_names>   # optional");
    expect(md).toContain("Rules:                            # optional");
    expect(md).toContain("Exceptions:                       # optional");
    expect(md).toContain("After import, ask about each field listed in `incomplete` (one question at a time), update workflows.md, and re-import.");
  });

  test("AC-5: START-HERE.md contains the Observe step with per-source consent and the gaps command, and site/start.md is identical", () => {
    const md = read(START);
    const siteMd = read(SITE_START);
    expect(siteMd).toBe(md);

    const iImport = md.indexOf("## 4) Import");
    const iBuild = md.indexOf("## 5) Build");
    expect(iImport).toBeGreaterThan(-1);
    expect(iBuild).toBeGreaterThan(iImport);

    const importSection = md.slice(iImport, iBuild);
    expect(importSection).toContain("Observe");
    expect(importSection).toContain("yes per source");
    expect(importSection).toContain("efk workflows gaps --json");
    expect(importSection).toContain("Observed steps:");
    expect(importSection).toContain("Observed from:");
  });
});
