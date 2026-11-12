import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { embeddedGuide } from "../src/embedded";
import { cli, errCode, mkCtx } from "./helpers";

describe("guide --harness", () => {
  test("AC-6: guide --harness hermes includes embeddedGuide verbatim, export EFK_ACTOR, and ends with efk daemon install", async () => {
    const r = await cli(mkCtx(), "guide", "--harness", "hermes");
    expect(r.code).toBe(0);
    expect(r.out).toContain(embeddedGuide());
    expect(r.out).toContain("export EFK_ACTOR=agent:hermes");
    expect(r.out.trimEnd()).toContain("## Finish");
    expect(r.out.trimEnd().endsWith("efk daemon install\n```".trimEnd())).toBe(true);
  });

  test("AC-7: guide --harness nope fails UNKNOWN_HARNESS and lists claude-code, hermes, generic without fake", async () => {
    const r = await cli(mkCtx(), "guide", "--harness", "nope");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("UNKNOWN_HARNESS");
    const err = JSON.parse(r.err) as { message: string; remediation: string };
    const text = `${err.message}\n${err.remediation}`;
    expect(text).toContain("claude-code");
    expect(text).toContain("hermes");
    expect(text).toContain("generic");
    expect(text).not.toContain("fake");
  });

  test("AC-8: guide without --harness matches embeddedGuide exactly", async () => {
    const r = await cli(mkCtx(), "guide");
    expect(r.code).toBe(0);
    expect(r.out).toBe(embeddedGuide());
  });

  test("AC-9: guide --harness hermes --reference fails with USAGE", async () => {
    const r = await cli(mkCtx(), "guide", "--harness", "hermes", "--reference");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("USAGE");
  });

  test("AC-10: docs/reference.md documents efk install-self and efk guide --harness", () => {
    const reference = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(reference).toContain("install-self [--json] [--dir <path>]");
    expect(reference).toContain("guide --harness <id> [--name <factory name>]");
  });
});
