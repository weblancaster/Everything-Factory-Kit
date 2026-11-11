import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectHarness } from "../src/harness/registry";

const ROOT = join(import.meta.dir, "..");

function readFixture(name: string): Record<string, string> {
  return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "harness", "pi", name), "utf8")) as Record<string, string>;
}

function readAdaptersReadme(): string {
  return readFileSync(join(ROOT, "adapters", "README.md"), "utf8");
}

describe("pi harness adapter", () => {
  test("H-1 detects pi from fixture env and reports env source", () => {
    const out = detectHarness(readFixture("env.json"));
    expect(out.id).toBe("pi");
    expect(out.source).toBe("env");
    expect(out.signals).toContain("PI_MODEL");
  });

  test("H-1 empty env fixture does not detect pi", () => {
    const out = detectHarness(readFixture("empty.json"));
    expect(out.id).not.toBe("pi");
  });

  test("H-3 override pi reports model_env-only capability and no install files", () => {
    const out = detectHarness({ EFK_HARNESS_ADAPTER: "pi" });
    expect(out.id).toBe("pi");
    expect(out.source).toBe("override");
    expect(out.capabilities).toEqual(["model_env"]);
    expect(out.install.files).toEqual([]);
  });

  test("H-3 override none disables detection", () => {
    const out = detectHarness({ EFK_HARNESS_ADAPTER: "none", PI_MODEL: "x" });
    expect(out.id).toBe("none");
    expect(out.source).toBe("override");
  });

  test("H-2 adapters README documents every Pi env marker used by detection", () => {
    const readme = readAdaptersReadme();
    expect(readme).toContain("`PI_MODEL`");
    expect(readme).toContain("`PI_CODING_AGENT=true`");
    expect(readme).toContain("`AI_AGENT=pi`");
    expect(readme).toContain("model_env");
    expect(readme).toContain("does not install hooks, files, or durable/board integrations");
  });
});
