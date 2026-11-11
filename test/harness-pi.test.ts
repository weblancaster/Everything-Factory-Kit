import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { harnessStatus } from "../src/commands/harness";
import { detectHarness } from "../src/harness/detect";
import { harnessAdapterById } from "../src/harness/registry";
import { mkCtx } from "./helpers";

const ROOT = join(import.meta.dir, "..");

function readFixture(name: string): NodeJS.ProcessEnv {
  return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "harness", "pi", name), "utf8")) as NodeJS.ProcessEnv;
}

function readAdaptersReadme(): string {
  return readFileSync(join(ROOT, "adapters", "README.md"), "utf8");
}

describe("pi harness adapter", () => {
  test("H-1: fixture env detects pi with source env and empty fixture is not pi", () => {
    const ctx = mkCtx();
    const detected = harnessStatus(ctx, readFixture("env.json"));
    expect(detected.id).toBe("pi");
    expect(detected.source).toBe("env");

    const empty = harnessStatus(ctx, readFixture("empty.json"));
    expect(empty.id).not.toBe("pi");
  });

  test("H-3: override pi reports model_env only and no integrations (no install files)", () => {
    const ctx = mkCtx();
    const status = harnessStatus(ctx, { EFK_HARNESS_ADAPTER: "pi" });
    expect(status.id).toBe("pi");
    expect(status.source).toBe("override");
    expect(status.capabilities).toEqual(["model_env"]);
    expect(status.integrations).toEqual([]);

    const adapter = harnessAdapterById("pi", { EFK_HARNESS_ADAPTER: "pi" });
    expect(adapter?.integrations ?? []).toEqual([]);
  });

  test("H-3: override none disables pi detection even with PI_MODEL set", () => {
    const detected = detectHarness({ EFK_HARNESS_ADAPTER: "none", PI_MODEL: "x" }, ROOT, { root: ROOT, exists: () => false });
    expect(detected.id).toBe("none");
    expect(detected.source).toBe("override");
  });

  test("H-2: adapters README documents every Pi env marker used by adapter detection", () => {
    const readme = readAdaptersReadme();
    expect(readme).toContain("`PI_MODEL`");
    expect(readme).toContain("`PI_CODING_AGENT=true`");
    expect(readme).toContain("`AI_AGENT=pi`");
    expect(readme).toContain("model_env");
    expect(readme).toContain("does not install hooks, files, or durable/board integrations");
  });
});
