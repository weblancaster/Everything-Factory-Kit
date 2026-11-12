import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EfkError } from "../src/errors";
import { installHarness, uninstallHarness, type HarnessAdapter } from "../src/harness/install";

const mkRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "efk-harness-"));
  mkdirSync(join(root, ".factory"), { recursive: true });
  return root;
};

const adapter = (): HarnessAdapter => ({
  id: "spec",
  capabilities: () => ["model_env"],
  integrations: [
    {
      id: "notes",
      capability: "board",
      files: () => [{ path: "docs/integration.md", content: "managed by efk" }],
    },
    {
      id: "settings",
      capability: "notify",
      files: () => [{ path: "config/harness.json", content: JSON.stringify({ efk: { enabled: true } }, null, 2) }],
    },
  ],
});

describe("harness install", () => {
  test("AC-4 install idempotent: two install runs write files only once and hashes stay equal", () => {
    const root = mkRoot();
    const first = installHarness(root, { harness: "spec", adapters: [adapter()] });
    expect(first.changed).toBeGreaterThan(0);

    const hashA = readFileSync(join(root, "docs/integration.md"), "utf8");
    const hashB = readFileSync(join(root, "config/harness.json"), "utf8");

    const second = installHarness(root, { harness: "spec", adapters: [adapter()] });
    expect(second.changed).toBe(0);

    expect(readFileSync(join(root, "docs/integration.md"), "utf8")).toBe(hashA);
    expect(readFileSync(join(root, "config/harness.json"), "utf8")).toBe(hashB);
  });

  test("AC-5 no clobber: unmarked md and conflicting json key return HARNESS_FILE_CONFLICT with bytes unchanged", () => {
    const rootMd = mkRoot();
    const mdPath = join(rootMd, "docs/integration.md");
    mkdirSync(join(rootMd, "docs"), { recursive: true });
    writeFileSync(mdPath, "user-authored content\n");
    const beforeMd = readFileSync(mdPath, "utf8");

    try {
      installHarness(rootMd, { harness: "spec", adapters: [adapter()] });
      throw new Error("expected conflict");
    } catch (error) {
      const efk = error as EfkError;
      expect(efk.code).toBe("HARNESS_FILE_CONFLICT");
    }
    expect(readFileSync(mdPath, "utf8")).toBe(beforeMd);

    const rootJson = mkRoot();
    mkdirSync(join(rootJson, "config"), { recursive: true });
    const jsonPath = join(rootJson, "config/harness.json");
    writeFileSync(jsonPath, `${JSON.stringify({ efk: { enabled: false }, user: true }, null, 2)}\n`);
    const beforeJson = readFileSync(jsonPath, "utf8");

    try {
      installHarness(rootJson, { harness: "spec", only: "settings", adapters: [adapter()] });
      throw new Error("expected conflict");
    } catch (error) {
      const efk = error as EfkError;
      expect(efk.code).toBe("HARNESS_FILE_CONFLICT");
    }
    expect(readFileSync(jsonPath, "utf8")).toBe(beforeJson);
  });

  test("AC-12-t2-install docs match harness install/uninstall usage and HARNESS_FILE_CONFLICT", () => {
    const reference = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(reference).toContain("harness install [--harness <id>] [--only <integration>] [--dry-run]");
    expect(reference).toContain("harness uninstall [--harness <id>] [--only <integration>] [--dry-run]");
    expect(reference).toContain("HARNESS_FILE_CONFLICT");
  });

  test("AC-6 uninstall precise: install then uninstall restores markdown user content bytes and json user keys", () => {
    const root = mkRoot();
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    const mdPath = join(root, "docs/integration.md");
    const jsonPath = join(root, "config/harness.json");
    const mdOriginal = [
      "# User heading",
      "",
      "Do not delete this user-authored section.",
      "",
      "<!-- efk:harness:notes begin -->",
      "previous managed content",
      "<!-- efk:harness:notes end -->",
      "",
      "User footer stays.",
      "",
    ].join("\n");
    const jsonOriginal = { user: { keep: true } };
    writeFileSync(mdPath, mdOriginal);
    writeFileSync(jsonPath, `${JSON.stringify(jsonOriginal, null, 2)}\n`);

    installHarness(root, { harness: "spec", adapters: [adapter()] });
    uninstallHarness(root, { harness: "spec", adapters: [adapter()] });

    expect(readFileSync(mdPath, "utf8")).toBe(mdOriginal);
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
    expect(parsed).toEqual(jsonOriginal);
  });
});
