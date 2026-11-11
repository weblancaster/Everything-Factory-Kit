import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { buildHermesInstallFiles, HERMES_APPROVALS_SKILL } from "../src/harness/adapters/hermes";
import { detectHarness } from "../src/harness/registry";

const fixture = (name: string) => join(import.meta.dir, "fixtures", "harness", "hermes", name);
const readJson = (name: string) => JSON.parse(readFileSync(fixture(name), "utf8")) as Record<string, string>;

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const s = statSync(abs);
      if (s.isDirectory()) walk(abs);
      else out.push(relative(root, abs));
    }
  };
  walk(root);
  return out.sort();
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const relPath of listFilesRecursive(root)) out[relPath] = readFileSync(join(root, relPath), "utf8");
  return out;
}

function installHermesFiles(root: string, roleIds: readonly string[]): void {
  for (const file of buildHermesInstallFiles(roleIds)) {
    const abs = join(root, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content);
  }
}

function uninstallHermesFiles(root: string, roleIds: readonly string[]): void {
  for (const file of buildHermesInstallFiles(roleIds)) {
    rmSync(join(root, file.path), { force: true });
  }
}

describe("hermes harness adapter", () => {
  test("H-1 detects hermes from fixture env and ignores empty env", () => {
    expect(detectHarness(readJson("env-hermes.json"))).toEqual({
      id: "hermes",
      source: "env",
      signals: ["HERMES_HOME=/tmp/hermes-home"],
    });
    expect(detectHarness(readJson("env-empty.json")).id).not.toBe("hermes");
  });

  test("H-3 dry-run install file list snapshot for engineer + reviewer roles", () => {
    const roleIds = ["engineer", "reviewer"];
    const dryRun = buildHermesInstallFiles(roleIds)
      .map((f) => f.path)
      .join("\n") + "\n";
    expect(dryRun).toBe(readFileSync(fixture("install-dry-run.txt"), "utf8"));
  });

  test("H-6 generated approval guidance references efk pending", () => {
    expect(HERMES_APPROVALS_SKILL).toContain("efk pending --json");
  });

  test("H-7 install/uninstall round-trip leaves files byte-identical", () => {
    const root = mkdtempSync(join(tmpdir(), "efk-hermes-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs", "note.md"), "unchanged\n");
      const before = snapshotTree(root);

      installHermesFiles(root, ["engineer", "reviewer"]);
      uninstallHermesFiles(root, ["engineer", "reviewer"]);

      const after = snapshotTree(root);
      expect(after).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
