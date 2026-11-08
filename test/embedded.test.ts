import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const START = join(ROOT, "START-HERE.md");

const target = (): string | null => {
  const p = process.platform;
  const a = process.arch;
  if (p === "darwin" && a === "arm64") return "bun-darwin-arm64";
  if (p === "darwin" && a === "x64") return "bun-darwin-x64";
  if (p === "linux" && a === "x64") return "bun-linux-x64";
  if (p === "linux" && a === "arm64") return "bun-linux-arm64";
  if (p === "win32" && a === "x64") return "bun-windows-x64";
  return null;
};

describe("embedded binary assets", () => {
  test("AC-1 guide + init --example work from compiled binary outside repo", () => {
    const t = target();
    if (!t) return;

    const dir = mkdtempSync(join(tmpdir(), "efk-embedded-"));
    const bin = join(dir, process.platform === "win32" ? "efk.exe" : "efk");
    try {
      const build = spawnSync("bun", ["build", join(ROOT, "src/cli.ts"), "--compile", "--target", t, "--outfile", bin], { encoding: "utf8" });
      expect(build.status).toBe(0);
      expect(existsSync(bin)).toBe(true);

      const guide = spawnSync(bin, ["guide"], { cwd: dir, encoding: "utf8" });
      expect(guide.status).toBe(0);
      expect(guide.stdout).toBe(readFileSync(START, "utf8"));

      const initDir = join(dir, "outside-repo");
      mkdirSync(initDir, { recursive: true });
      const init = spawnSync(bin, ["init", "--example", "content-marketing"], { cwd: initDir, encoding: "utf8" });
      expect(init.status).toBe(0);
      expect(existsSync(join(initDir, ".factory", "efk.yaml"))).toBe(true);
      expect(existsSync(join(initDir, ".factory", "checks", "post-rules.ts"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
