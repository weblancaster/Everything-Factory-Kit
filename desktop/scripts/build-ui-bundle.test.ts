import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { defaultVersion, makeManifest, tar, treeHash } from "./build-ui-bundle";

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

test("AC-3: hash equals the Go TreeHash on the shared fixture file", () => {
  const fx = JSON.parse(
    readFileSync(new URL("../../internal/uibundle/testdata/treehash.json", import.meta.url), "utf8"),
  ) as { files: Record<string, string>; sha256: string };
  const m = new Map(Object.entries(fx.files).map(([k, v]) => [k, Buffer.from(v)] as [string, Uint8Array]));
  expect(treeHash(m)).toBe(fx.sha256);
});

test("AC-3: tar output is 512-aligned and ends with two zero blocks", () => {
  const t = tar([["index.html", Buffer.from("hi")]]);
  expect(t.length % 512).toBe(0);
  expect(t.length).toBe(512 + 512 + 1024);
});

test("AC-10: default version is <shell>-ui.<UTC yyyymmddhhmmss>", () => {
  expect(defaultVersion("0.1.0", new Date("2026-11-19T09:15:22.123Z"))).toBe("0.1.0-ui.20261119091522");
  expect(defaultVersion("0.1.0")).toMatch(/^0\.1\.0-ui\.\d{14}$/);
});
