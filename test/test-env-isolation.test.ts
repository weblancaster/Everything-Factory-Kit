import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

describe("test env isolation (self-83)", () => {
  test('AC-3: daemon-driven test with recording osascript first on PATH records zero calls', () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-env-iso-"));
    const fakeBin = join(dir, "bin");
    const logPath = join(dir, "osascript.log");
    mkdirSync(fakeBin, { recursive: true });

    const osascriptPath = join(fakeBin, "osascript");
    writeFileSync(osascriptPath, `#!/bin/sh\necho "$*" >> "${logPath}"\nexit 0\n`, "utf8");
    chmodSync(osascriptPath, 0o755);

    const res = Bun.spawnSync(["bun", "test", "test/daemon-recovery.test.ts", "-t", "AC-4"], {
      cwd: ROOT,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).toBe(0);
    expect(existsSync(logPath)).toBe(false);
  });

  test("AC-4: harness tests pass in subprocess even when HERMES_* variables are set", () => {
    const res = Bun.spawnSync(["bun", "test", "test/harness.test.ts", "test/harness-hermes.test.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        HERMES_HOME: "/tmp/real-hermes",
        HERMES_SESSION_ID: "x",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    if (res.exitCode !== 0) {
      throw new Error(`${res.stdout.toString()}\n${res.stderr.toString()}`);
    }

    const output = `${res.stdout.toString()}\n${res.stderr.toString()}`;
    expect(output).toContain("0 fail");
  });
});
