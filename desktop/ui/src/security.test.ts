import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("AC-6: capabilities do not expose dashboard window label or remote URLs", () => {
  const root = join(import.meta.dir, "..", "..");
  const capsDir = join(root, "src-tauri", "capabilities");
  const files = readdirSync(capsDir).filter((name) => name.endsWith(".json"));

  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(capsDir, file), "utf8")) as { windows?: string[]; permissions?: Array<Record<string, unknown>> };
    expect(parsed.windows?.includes("dashboard")).toBe(false);

    for (const perm of parsed.permissions ?? []) {
      const remote = (perm as { remote?: { urls?: unknown[] } }).remote;
      expect(remote?.urls).toBeUndefined();
    }
  }

  const tauri = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")) as Record<string, unknown>;
  const text = JSON.stringify(tauri);
  expect(text).not.toContain("127.0.0.1");
  expect(text).not.toContain("localhost");
});
