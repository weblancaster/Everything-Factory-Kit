import { expect, test } from "bun:test";
import { makeManifest, tar, treeHash } from "./build-ui-bundle";

const files = new Map<string, Uint8Array>([
  ["index.html", Buffer.from("<html></html>")],
  ["assets/app.js", Buffer.from("x()")],
]);

test("AC-3: manifest carries version, min_shell and a stable sha256", () => {
  const m = makeManifest("1.2.3", "0.1.0", files);
  expect(m.version).toBe("1.2.3");
  expect(m.min_shell).toBe("0.1.0");
  expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(m.sha256).toBe(treeHash(new Map([...files].reverse())));
});

test("AC-3: hash matches the Go uibundle.TreeHash algorithm (fixed vector)", () => {
  expect(treeHash(files)).toBe("fd2b1210660eda7660290393f88b4b67cf6f597922805a6494c4b9a966026485");
});

test("AC-3: tar output is 512-aligned and ends with two zero blocks", () => {
  const t = tar([["index.html", Buffer.from("hi")]]);
  expect(t.length % 512).toBe(0);
  expect(t.length).toBe(512 + 512 + 1024);
});
