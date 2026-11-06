import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followFile, parseActivityLine } from "../src/watch/tail";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("watch tail", () => {
  test("followFile emits appended lines once, including partial completion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-tail-"));
    const file = join(dir, "worker.log");
    writeFileSync(file, "");
    const got: string[] = [];
    const stop = followFile(file, (line) => got.push(line));
    try {
      writeFileSync(file, "one\n", { flag: "a" });
      await sleep(120);
      writeFileSync(file, "two", { flag: "a" });
      await sleep(120);
      writeFileSync(file, "-part\nthree\n", { flag: "a" });
      await sleep(120);
      expect(got).toEqual(["one", "two-part", "three"]);
    } finally {
      stop();
    }
  });

  test("followFile survives file not existing yet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-tail-"));
    const file = join(dir, "later.log");
    const got: string[] = [];
    const stop = followFile(file, (line) => got.push(line));
    try {
      await sleep(80);
      writeFileSync(file, "hello\n");
      await sleep(120);
      expect(got).toEqual(["hello"]);
    } finally {
      stop();
    }
  });

  test("pi json tool line maps to tool activity", () => {
    const line = '{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/x.ts"}}';
    expect(parseActivityLine(line)).toEqual({ kind: "tool", line: "edit src/x.ts" });
  });

  test("plain text maps to text activity", () => {
    expect(parseActivityLine("building...")).toEqual({ kind: "text", line: "building..." });
  });

  test("overlong line is clipped to 200 chars", () => {
    const over = "x".repeat(280);
    const out = parseActivityLine(over);
    expect(out.kind).toBe("text");
    expect(out.line.length).toBe(200);
  });

  test("sample types map to known kinds", () => {
    const lines = readFileSync("test/fixtures/watch/pi-json.sample.jsonl", "utf8").trim().split("\n");
    const mapped = lines.map((l) => parseActivityLine(l));
    expect(mapped.some((m) => m.kind === "tool")).toBe(true);
    expect(mapped.some((m) => m.line === "unknown_event")).toBe(true);
  });

  test("gate log lines are still text in parser", () => {
    expect(parseActivityLine("bun test: 98/145")).toEqual({ kind: "text", line: "bun test: 98/145" });
  });

  test("invalid json line falls back to text", () => {
    expect(parseActivityLine("{bad")).toEqual({ kind: "text", line: "{bad" });
  });

  test("tool without path still emits tool name", () => {
    expect(parseActivityLine('{"type":"tool_execution_start","toolName":"read"}')).toEqual({ kind: "tool", line: "read" });
  });
});
