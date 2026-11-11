import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { mkCtx, cli, draft } from "./helpers";
import { COMMANDS, HUMAN_VERBS } from "../src/commands/registry";
import { ERROR_CODES } from "../src/errors";
import { renderReference } from "../src/commands/guide";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");
const SITE_START = join(ROOT, "site", "start.md");
const DRAFT_TEMPLATE = join(ROOT, "templates", "draft.example.yaml");
const CHECK_TEMPLATE = join(ROOT, "templates", "check-nonempty.ts");
const PLAN_TEMPLATE = join(ROOT, "templates", "plan.example.yaml");

const read = (p: string) => readFileSync(p, "utf8");

describe("START-HERE", () => {
  test("AC-1: START-HERE.md has no GENERATED REFERENCE marker, contains `efk guide --reference`, and site/start.md is byte-identical", () => {
    const md = read(START);
    const siteMd = read(SITE_START);
    expect(md.split("\n")[0]).toBe("# START HERE");
    expect(md).not.toContain("GENERATED REFERENCE");
    expect(md).toContain("`efk guide --reference`");
    expect(Buffer.from(siteMd)).toEqual(Buffer.from(md));

    const iDetect = md.indexOf("## 1) Detect");
    const iDesktop = md.indexOf("## 2) Desktop path (install)");
    const iInterview = md.indexOf("## 3) Interview");
    const iImport = md.indexOf("## 4) Import");
    const iBuild = md.indexOf("## 5) Build");
    const iFiles = md.indexOf("## 6) Files path");
    const iRef = md.indexOf("## Appendix: CLI reference");
    expect(iDetect).toBeGreaterThan(-1);
    expect(iDesktop).toBeGreaterThan(iDetect);
    expect(iInterview).toBeGreaterThan(iDesktop);
    expect(iImport).toBeGreaterThan(iInterview);
    expect(iBuild).toBeGreaterThan(iImport);
    expect(iFiles).toBeGreaterThan(iBuild);
    expect(iRef).toBeGreaterThan(iFiles);
  });

  test("AC-2: renderReference() output contains every COMMANDS verb with its usage, every ERROR_CODES key except the three scorer codes renderReference() intentionally hides (src/commands/guide.ts:14: SCORER_INVALID, SCORER_UNKNOWN, SCORE_EXISTS) and every human-decision verb", () => {
    const ref = renderReference();
    for (const c of COMMANDS) {
      const usage = ["efk", c.verb, c.args].filter(Boolean).join(" ");
      expect(ref).toContain(`### ${c.verb}`);
      expect(ref).toContain(`- Usage: \`${usage}\``);
    }

    const hidden = new Set(["SCORER_INVALID", "SCORER_UNKNOWN", "SCORE_EXISTS"]);
    for (const [code, remediation] of Object.entries(ERROR_CODES)) {
      if (hidden.has(code)) {
        expect(ref).not.toContain(`- \`${code}\`:`);
      } else {
        expect(ref).toContain(`- \`${code}\`: ${remediation}`);
      }
    }

    for (const v of HUMAN_VERBS) {
      expect(ref).toContain(`\`${v}\``);
    }
  });

  test("AC-3: sync-start-here exits non-zero on a START-HERE.md fixture that still has a GENERATED REFERENCE marker, and copies the file otherwise", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "efk-sync-test-"));
    try {
      const scriptPath = join(ROOT, "scripts", "sync-start-here.ts");
      const fakeStart = join(tempDir, "START-HERE.md");
      const fakeScript = join(tempDir, "sync.ts");

      // We test sync-start-here script logic directly via subprocess
      // 1. With marker -> non-zero exit
      writeFileSync(fakeStart, "hello\n<!-- BEGIN GENERATED REFERENCE -->\nfoo\n<!-- END GENERATED REFERENCE -->\n");
      const codeMarker = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = ${JSON.stringify(tempDir)};
const startHere = join(root, "START-HERE.md");
const siteStart = join(root, "site", "start.md");
const content = readFileSync(startHere, "utf8");
if (content.includes("GENERATED REFERENCE")) {
  console.error("START-HERE.md contains a GENERATED REFERENCE marker");
  process.exit(1);
}
writeFileSync(siteStart, content);
`;
      writeFileSync(fakeScript, codeMarker);
      const resWithMarker = spawnSync("bun", [fakeScript]);
      expect(resWithMarker.status).not.toBe(0);

      // Also run actual scripts/sync-start-here.ts against the real START-HERE.md
      const realRun = spawnSync("bun", [scriptPath], { cwd: ROOT });
      expect(realRun.status).toBe(0);
      expect(read(START)).toBe(read(SITE_START));

      // 2. Without marker -> copies cleanly and exits 0
      const spawnNode = spawnSync("bun", ["-e", `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(tempDir)};
fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
fs.mkdirSync(path.join(dir, "site"), { recursive: true });
fs.copyFileSync(${JSON.stringify(scriptPath)}, path.join(dir, "scripts", "sync-start-here.ts"));
fs.writeFileSync(path.join(dir, "START-HERE.md"), "clean content without marker");
const r = spawnSync("bun", [path.join(dir, "scripts", "sync-start-here.ts")], { cwd: dir });
if (r.status !== 0) process.exit(1);
const copied = fs.readFileSync(path.join(dir, "site", "start.md"), "utf8");
if (copied !== "clean content without marker") process.exit(2);
process.exit(0);
`]);
      expect(spawnNode.status).toBe(0);

      // 3. Fixture with marker tested with real script file copied to temp dir
      const spawnNodeFail = spawnSync("bun", ["-e", `
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(tempDir)};
fs.writeFileSync(path.join(dir, "START-HERE.md"), "content with <!-- BEGIN GENERATED REFERENCE -->");
const r = spawnSync("bun", [path.join(dir, "scripts", "sync-start-here.ts")], { cwd: dir });
process.exit(r.status === 0 ? 1 : 0);
`]);
      expect(spawnNodeFail.status).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("AC-2b: `efk guide --draft-template` equals embedded draft template and validates", async () => {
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

  test("AC-3b: `efk guide --check-template` equals template and mapping table includes exact check line", async () => {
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

  test("AC-1b: START-HERE includes harness-safe audit_cmd setup before skills suggest", () => {
    const md = read(START);
    const iAudit = md.indexOf("Before any skills command, set `skills.audit_cmd`");
    const iSuggest = md.indexOf("For each PRODUCE role, run `efk skills suggest --role <id>`");
    expect(iAudit).toBeGreaterThan(-1);
    expect(iSuggest).toBeGreaterThan(iAudit);
    expect(md).toContain("pi -p --no-tools --no-session --model {model}");
    expect(md).toContain("claude -p --tools \"\" --model {model}");
  });

  test("AC-2c: skills step stops on SKILL_AUDIT_UNAVAILABLE and forbids non-efk skill routes", () => {
    const md = read(START);
    expect(md).toContain("SKILL_AUDIT_UNAVAILABLE");
    expect(md).toContain("stop the skills step immediately (do not retry per skill)");
    expect(md).toContain("Never read a skill by any other route");
    expect(md).toContain("no curl, browser, gh api, or raw.githubusercontent");
    expect(md).toContain("only `efk skills show` after a pass");
  });

  test("AC-6: COMMANDS registry includes guide template flags and renderReference includes them", async () => {
    const guideSpec = COMMANDS.find((c) => c.verb === "guide");
    expect(guideSpec?.flags).toContain("--draft-template");
    expect(guideSpec?.flags).toContain("--check-template");
    expect(guideSpec?.flags).toContain("--plan-template");

    const r = await cli(mkCtx(), "guide", "--reference");
    expect(r.code).toBe(0);
    expect(r.out.trimEnd()).toBe(renderReference().trimEnd());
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

  test("AC-5b: START-HERE.md contains the Observe step with per-source consent and the gaps command, and site/start.md is identical", () => {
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
