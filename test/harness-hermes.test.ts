import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { HERMES_APPROVALS_SKILL } from "../src/harness/adapters/hermes";
import { cli, mkCtx } from "./helpers";

const fixture = (name: string) => join(import.meta.dir, "fixtures", "harness", "hermes", name);
const readJson = (name: string) => JSON.parse(readFileSync(fixture(name), "utf8")) as Record<string, string>;

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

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

describe("hermes harness adapter", () => {
  test("H-1 fixture env -> efk harness --json detects hermes; empty env does not", async () => {
    await withEnv({ ...readJson("env-hermes.json"), EFK_HARNESS_ADAPTER: undefined }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string; source: string; signals: string[] };
      expect(body.id).toBe("hermes");
      expect(body.source).toBe("env");
      expect(body.signals).toEqual(["HERMES_HOME=/tmp/hermes-home"]);
    });

    await withEnv({ ...readJson("env-empty.json"), EFK_HARNESS_ADAPTER: undefined }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string };
      expect(body.id).not.toBe("hermes");
    });
  });

  test("H-3 EFK_HARNESS_ADAPTER=hermes efk harness install --dry-run reports planned installs without writing files", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "efk.yaml"), "roles:\n  - id: engineer\n  - id: reviewer\n");
    const before = snapshotTree(ctx.root);

    await withEnv({ EFK_HARNESS_ADAPTER: "hermes" }, async () => {
      const res = await cli(ctx, "harness", "install", "--harness", "hermes", "--dry-run");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { harness: string; installs: number; changed: number };
      expect(body.harness).toBe("hermes");
      expect(body.installs).toBeGreaterThan(0);
      expect(body.changed).toBe(0);
    });

    expect(snapshotTree(ctx.root)).toEqual(before);
  });

  test("H-6 generated approval guidance references efk pending", () => {
    expect(HERMES_APPROVALS_SKILL).toContain("efk pending --json");
  });

  test("H-7 install then uninstall keeps user files byte-identical and clears installs in manifest", async () => {
    const root = mkdtempSync(join(tmpdir(), "efk-hermes-"));
    const ctx = mkCtx({ root });
    try {
      mkdirSync(join(root, ".factory"), { recursive: true });
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, ".factory", "efk.yaml"), "roles:\n  - id: engineer\n  - id: reviewer\n");
      writeFileSync(join(root, "docs", "note.md"), "unchanged\n");
      const before = snapshotTree(root);

      expect((await cli(ctx, "harness", "install", "--harness", "hermes")).code).toBe(0);
      expect((await cli(ctx, "harness", "uninstall", "--harness", "hermes")).code).toBe(0);

      const after = snapshotTree(root);
      expect(after["docs/note.md"]).toBe(before["docs/note.md"]);
      expect(after[".factory/efk.yaml"]).toBe(before[".factory/efk.yaml"]);
      const manifest = JSON.parse(after[".factory/harness.json"] ?? "{}") as { installs?: unknown[] };
      expect(Array.isArray(manifest.installs)).toBe(true);
      expect(manifest.installs).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
