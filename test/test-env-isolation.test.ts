import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveUserConfigPath } from "../src/user-config";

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

describe("test env isolation (self-85)", () => {
  // measured p95 3031ms x3
  test("AC-2: plan-review and autonomy tests ignore real user config env vars", () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-user-config-"));
    const homeDir = join(dir, "home");
    const xdgDir = join(dir, "xdg");
    const configRelPath = join("efk", "config.yaml");
    const homeConfigPath = join(homeDir, ".config", configRelPath);
    const xdgConfigPath = join(xdgDir, configRelPath);
    const configContent = "model: github-copilot/claude-opus-5.5\nautonomy:\n  default: on\n";

    mkdirSync(dirname(homeConfigPath), { recursive: true });
    mkdirSync(dirname(xdgConfigPath), { recursive: true });
    writeFileSync(homeConfigPath, configContent, "utf8");
    writeFileSync(xdgConfigPath, configContent, "utf8");

    const res = Bun.spawnSync(["bun", "test", "test/plan-review.test.ts", "test/autonomy.test.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgDir,
        EFK_USER_CONFIG: xdgConfigPath,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    if (res.exitCode !== 0) {
      throw new Error(`${res.stdout.toString()}\n${res.stderr.toString()}`);
    }

    expect(res.exitCode).toBe(0);
  }, 10000);

  test("AC-3: resolveUserConfigPath points under isolated preload XDG config directory and file is absent", () => {
    const xdgConfigHome = process.env.XDG_CONFIG_HOME;
    expect(xdgConfigHome).toBeDefined();

    const configPath = resolveUserConfigPath();

    expect(configPath.startsWith(`${xdgConfigHome}/`)).toBe(true);
    expect(existsSync(configPath)).toBe(false);
  });
});
