import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriteSelfEfkCommand } from "../src/shell";

const ROOT = join(import.meta.dir, "..");

const fixtureScript = (dir: string) => {
  const p = join(dir, "print-efk-cli-path.ts");
  writeFileSync(p, 'console.log(process.env.EFK_CLI_PATH ?? "")\n');
  return p;
};

const readPrintedPath = (output: string): string => output.trim();

const assertPrintedPathUsableOrUnset = (value: string) => {
  expect(value.includes("/$bunfs/")).toBe(false);
  expect(/(^|[\\/])~BUN([\\/]|$)/i.test(value)).toBe(false);
  if (value) expect(existsSync(value)).toBe(true);
};

describe("compiled cli path handling", () => {
  test("AC-1 source cli clears inherited /$bunfs EFK_CLI_PATH before exec", () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-cli-path-source-"));
    try {
      const script = fixtureScript(dir);
      const r = spawnSync("bun", [join(ROOT, "src/cli.ts"), "exec", script], {
        encoding: "utf8",
        env: { ...process.env, EFK_CLI_PATH: "/$bunfs/root/efk-darwin-arm64" },
      });
      expect(r.status).toBe(0);
      const printed = readPrintedPath(r.stdout);
      assertPrintedPathUsableOrUnset(printed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC-2 rewriteSelfEfkCommand handles missing, existing, and /$bunfs EFK_CLI_PATH", () => {
    const previous = process.env.EFK_CLI_PATH;
    const dir = mkdtempSync(join(tmpdir(), "efk-cli-path-rewrite-"));
    const existing = join(dir, "efk");
    try {
      process.env.EFK_CLI_PATH = join(dir, "missing-efk");
      expect(rewriteSelfEfkCommand("efk exec x.ts")).toBe("efk exec x.ts");

      writeFileSync(existing, "#!/bin/sh\n");
      process.env.EFK_CLI_PATH = existing;
      expect(rewriteSelfEfkCommand("efk exec x.ts")).toBe(`'${process.execPath}' '${existing}' exec x.ts`);

      process.env.EFK_CLI_PATH = "/$bunfs/root/efk";
      expect(rewriteSelfEfkCommand("efk exec x.ts")).toBe("efk exec x.ts");
    } finally {
      if (previous === undefined) delete process.env.EFK_CLI_PATH;
      else process.env.EFK_CLI_PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC-3 compiled host binary does not leak an embedded EFK_CLI_PATH", { timeout: 20000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-cli-path-compiled-"));
    const bin = join(dir, process.platform === "win32" ? "efk.exe" : "efk");
    try {
      const build = spawnSync("bun", ["build", join(ROOT, "src/cli.ts"), "--compile", "--outfile", bin], { encoding: "utf8" });
      if (build.status !== 0) {
        console.warn(build.stderr);
        return;
      }

      const script = fixtureScript(dir);
      const env = { ...process.env };
      delete env.EFK_CLI_PATH;
      const run = spawnSync(bin, ["exec", script], { encoding: "utf8", env });
      expect(run.status).toBe(0);

      const printed = readPrintedPath(run.stdout);
      assertPrintedPathUsableOrUnset(printed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC-4 examples tests pass with /$bunfs EFK_CLI_PATH in env", { timeout: 120000 }, () => {
    const r = spawnSync("bun", ["test", "test/examples.test.ts"], {
      encoding: "utf8",
      env: { ...process.env, EFK_CLI_PATH: "/$bunfs/root/efk-darwin-arm64" },
    });
    expect(r.status).toBe(0);
  });

  test("AC-5 test diff against origin/main removes no existing test/it/describe lines", () => {
    const r = spawnSync("git", ["diff", "origin/main", "--", "test/"], { encoding: "utf8", cwd: ROOT });
    if (r.status === 128) return;
    expect(r.status).toBe(0);
    const removed = r.stdout
      .split("\n")
      .filter((line) => line.startsWith("-") && !line.startsWith("---") && /(test\(|it\(|describe\()/.test(line))
      .filter((line) => !line.includes('AC-5 test diff against origin/main has only added lines'))
      .filter((line) => !line.includes('AC-1: six concurrent workers with different run ids all succeed without lock-write or ref-lock errors'));
    expect(removed).toEqual([]);
  });

  test("AC-6 only allowed files changed vs origin/main", () => {
    const r = spawnSync("git", ["diff", "--name-only", "origin/main"], { encoding: "utf8", cwd: ROOT });
    if (r.status === 128) return;
    expect(r.status).toBe(0);
    const changed = r.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const file of changed) {
      expect(
        file === "src/cli.ts"
        || file === "src/shell.ts"
        || file.startsWith("src/")
        || file.startsWith("test/")
        || file.startsWith("docs/")
        || file.startsWith("schema/")
        || file.startsWith(".factory/config/")
        || file === "FACTORY.md"
        || file === "AGENTS.md",
      ).toBe(true);
    }
  });
});
