import { describe, expect, test } from "bun:test";
import pkg from "../package.json";

describe("build:bin script", () => {
  test("lists the expected target->outfile pairs", () => {
    const scripts = (pkg as { scripts?: Record<string, string> }).scripts ?? {};
    const buildBin = scripts["build:bin"];
    expect(typeof buildBin).toBe("string");

    const expected = [
      ["--target bun-darwin-arm64", "--outfile dist/efk-darwin-arm64"],
      ["--target bun-darwin-x64", "--outfile dist/efk-darwin-x64"],
      ["--target bun-linux-x64", "--outfile dist/efk-linux-x64"],
      ["--target bun-linux-arm64", "--outfile dist/efk-linux-arm64"],
      ["--target bun-windows-x64", "--outfile dist/efk-windows-x64.exe"],
    ];

    for (const [target, outfile] of expected) {
      expect(buildBin).toContain(target);
      expect(buildBin).toContain(outfile);
    }
  });
});
