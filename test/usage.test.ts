import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUsage, usageFromPiLog } from "../src/usage";
import { EfkError } from "../src/errors";

const FIXTURE = join(import.meta.dir, "fixtures", "pi-worker.log");

describe("parseUsage", () => {
  test("valid usage object parses", () => {
    expect(parseUsage({ input_tokens: 3, output_tokens: 7, cost_usd: 0.12, source: "harness" })).toEqual({
      input_tokens: 3,
      output_tokens: 7,
      cost_usd: 0.12,
      source: "harness",
    });
  });

  test("missing usage returns null", () => {
    expect(parseUsage(undefined)).toBeNull();
    expect(parseUsage(null)).toBeNull();
  });

  test("negative values throw RESULT_INVALID", () => {
    expect(() => parseUsage({ input_tokens: -1, output_tokens: 0, cost_usd: 0, source: "self" })).toThrow(EfkError);
    try {
      parseUsage({ input_tokens: -1, output_tokens: 0, cost_usd: 0, source: "self" });
      throw new Error("expected parseUsage to throw");
    } catch (e) {
      expect((e as EfkError).code).toBe("RESULT_INVALID");
    }
  });

  test("wrong types throw RESULT_INVALID", () => {
    expect(() => parseUsage({ input_tokens: 1.2, output_tokens: 0, cost_usd: 0, source: "self" })).toThrow(EfkError);
    expect(() => parseUsage({ input_tokens: 1, output_tokens: "2", cost_usd: 0, source: "self" })).toThrow(EfkError);
    expect(() => parseUsage({ input_tokens: 1, output_tokens: 2, cost_usd: "0.1", source: "self" })).toThrow(EfkError);
    expect(() => parseUsage({ input_tokens: 1, output_tokens: 2, cost_usd: 0.1, source: "other" })).toThrow(EfkError);
  });
});

describe("usageFromPiLog", () => {
  test("sums assistant message_end usage from fixture; source estimate", () => {
    expect(usageFromPiLog(FIXTURE)).toEqual({
      input_tokens: 20,
      output_tokens: 14,
      cost_usd: 0.75,
      source: "estimate",
    });
  });

  test("fromOffset reads only the new session", () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-usage-"));
    const path = join(dir, "worker.log");
    writeFileSync(path, [
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", usage: { input: 8, output: 4, cacheRead: 1, cacheWrite: 1, cost: { total: 1, totalFromProvider: true } } },
      }),
      "",
    ].join("\n"));

    const offset = statSync(path).size;
    const suffix = [
      "garbage",
      JSON.stringify({ type: "message_start", message: { role: "assistant", usage: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999, cost: { total: 999, totalFromProvider: true } } } }),
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, cost: { total: 0.5, totalFromProvider: false } } },
      }),
      JSON.stringify({ type: "turn_end", usage: { input: 999, output: 999, cacheRead: 999, cacheWrite: 999, cost: { total: 999, totalFromProvider: true } } }),
      "",
    ].join("\n");
    writeFileSync(path, `${readFileSync(path, "utf8")}${suffix}`);

    expect(usageFromPiLog(path, offset)).toEqual({
      input_tokens: 11,
      output_tokens: 3,
      cost_usd: 0.5,
      source: "estimate",
    });
  });
});
