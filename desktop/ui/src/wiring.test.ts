import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const tauriLib = join(repo, "src-tauri", "src", "lib.rs");

test("AC-1: ALLOW_LIST has 10 entries including update commands and handlers are async", () => {
  const lib = readFileSync(tauriLib, "utf8");
  expect(lib).toContain("pub const ALLOW_LIST: [&str; 10]");
  expect(lib).toContain('"update_check"');
  expect(lib).toContain('"update_apply"');
  expect(lib).toContain("pub async fn update_check");
  expect(lib).toContain("pub async fn update_apply");
  expect(lib).toContain("app_commands::update_check");
  expect(lib).toContain("app_commands::update_apply");
});

test("AC-1: build.rs and capabilities/main.json unchanged constraints", () => {
  const caps = JSON.parse(readFileSync(join(repo, "src-tauri", "capabilities", "main.json"), "utf8")) as any;
  expect(caps.permissions).toEqual(["core:default"]);

  const buildRs = readFileSync(join(repo, "src-tauri", "build.rs"), "utf8");
  expect(buildRs).not.toContain("AppManifest");
});
