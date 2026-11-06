import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { followFile, parseActivityLine } from "../src/watch/tail";

const waitFor = async (fn: () => boolean, ms = 1200): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await delay(20);
  }
  throw new Error("timeout");
};

describe("watch tail", () => {
  test("followFile emits each appended line once across appends and partial lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-tail-"));
    const path = join(dir, "worker.log");
    writeFileSync(path, "");
    const got: string[] = [];
    const f = followFile(path, (line) => got.push(line));

    appendFileSync(path, "one\n");
    appendFileSync(path, "two");
    await delay(40);
    appendFileSync(path, "-done\nthree\n");
    appendFileSync(path, "four\n");

    await waitFor(() => got.length === 4);
    expect(got).toEqual(["one", "two-done", "three", "four"]);
    f.stop();
  });

  test("followFile survives file not existing yet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-tail-"));
    const path = join(dir, "later.log");
    const got: string[] = [];
    const f = followFile(path, (line) => got.push(line));

    await delay(120);
    writeFileSync(path, "created\n");
    appendFileSync(path, "next\n");

    await waitFor(() => got.length === 2);
    expect(got).toEqual(["created", "next"]);
    f.stop();
  });

  test("pi json tool line maps to tool activity", () => {
    const parsed = parseActivityLine("worker.log", '{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/x.ts"}}');
    expect(parsed).toEqual({ kind: "tool", line: "edit src/x.ts" });
  });

  test("plain text maps to text activity", () => {
    const parsed = parseActivityLine("worker.log", "bun test: 98/145");
    expect(parsed).toEqual({ kind: "text", line: "bun test: 98/145" });
  });

  test("unknown json type maps to text with type name", () => {
    const parsed = parseActivityLine("worker.log", '{"type":"mystery_event","foo":1}');
    expect(parsed).toEqual({ kind: "text", line: "mystery_event" });
  });

  test("line over 200 chars is cut", () => {
    const parsed = parseActivityLine("worker.log", "x".repeat(350));
    expect(parsed.line.length).toBe(200);
  });

  test("pr-gates log maps to gate kind", () => {
    const parsed = parseActivityLine("pr-gates.log", "bun test: pass");
    expect(parsed.kind).toBe("gate");
  });

  test("sample fixture types parse without crashing", () => {
    const lines = Bun.file("test/fixtures/watch/pi-json.sample.jsonl").text();
    return lines.then((raw) => {
      const parsed = raw.trim().split("\n").map((line) => parseActivityLine("worker.log", line));
      expect(parsed.length).toBe(20);
      expect(parsed.some((x) => x.kind === "tool")).toBe(true);
    });
  });
});
