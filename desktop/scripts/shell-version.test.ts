import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

// A UI bundle's default `min_shell` is the shell version of the tree it was built from (build-ui-bundle.ts reads
// tauri.conf.json), and `uiboot::compatible` loads a bundle only on a shell at or above it. The UI calls
// setBadgeCount, which a shell accepts only when its capabilities grant core:window:allow-set-badge-count. A bundle
// that calls it must therefore never load on a shell older than the first one that grants it.
const FIRST_SHELL_WITH_BADGE_PERMISSION = "0.4.0";

const fromShell = (rel: string): string => readFileSync(new URL(`../src-tauri/${rel}`, import.meta.url), "utf8");
const confVersion = (): string => JSON.parse(fromShell("tauri.conf.json")).version;
const cargoVersion = (): string => fromShell("Cargo.toml").match(/^version = "([^"]+)"/m)![1];
const lockVersion = (): string => fromShell("Cargo.lock").match(/\[\[package\]\]\nname = "efk-desktop"\nversion = "([^"]+)"/)![1];
const atLeast = (v: string, min: string): boolean => {
  const [a, b] = [v, min].map((s) => s.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

test("the shell is at least the first version that grants setBadgeCount to the installed UI bundle", () => {
  expect(JSON.parse(fromShell("capabilities/ui-bundle.json")).permissions).toContain("core:window:allow-set-badge-count");
  expect(atLeast(confVersion(), FIRST_SHELL_WITH_BADGE_PERMISSION)).toBe(true);
});

test("tauri.conf.json, Cargo.toml and Cargo.lock carry one shell version", () => {
  expect(cargoVersion()).toBe(confVersion());
  expect(lockVersion()).toBe(confVersion());
});

test("atLeast compares numerically, not as text", () => {
  expect(atLeast("0.4.0", "0.4.0")).toBe(true);
  expect(atLeast("0.10.0", "0.4.0")).toBe(true);
  expect(atLeast("1.0.0", "0.4.0")).toBe(true);
  expect(atLeast("0.3.9", "0.4.0")).toBe(false);
  expect(atLeast("0.4.0", "0.4.1")).toBe(false);
});
