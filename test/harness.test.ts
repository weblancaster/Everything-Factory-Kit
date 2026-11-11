import { describe, expect, test } from "bun:test";
import { HARNESS_ADAPTERS } from "../src/harness/registry";

describe("harness safety", () => {
  test("AC-11 no approval path in harness sources or generated files", () => {
    for (const adapter of HARNESS_ADAPTERS) {
      const files = adapter.installPlan(["engineer", "reviewer"]);
      for (const file of files) {
        expect(file.content).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
      }
    }
  });
});
