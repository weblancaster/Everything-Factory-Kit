import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { killSpec, prependOwnExecDirToPath, shellSpec } from "../src/shell";

describe("portable shell helpers", () => {
  test("win32 shell spec uses cmd.exe argv and windowsHide", () => {
    const s = shellSpec("echo hi", "win32");
    expect(s).toEqual({ file: "cmd.exe", args: ["/d", "/s", "/c", "echo hi"], windowsHide: true });
  });

  test("posix shell spec uses /bin/sh -c", () => {
    const s = shellSpec("echo hi", "darwin");
    expect(s).toEqual({ file: "/bin/sh", args: ["-c", "echo hi"] });
  });

  test("win32 kill spec uses taskkill /T /F /PID", () => {
    const k = killSpec(1234, "SIGTERM", "win32");
    expect(k).toEqual({ kind: "taskkill", file: "taskkill", args: ["/T", "/F", "/PID", "1234"] });
  });

  test("PATH prepend keeps original key casing", () => {
    const env = prependOwnExecDirToPath({ Path: "C:\\Windows\\System32" }, { platform: "win32", execPath: "C:\\Tools\\efk.exe" });
    expect(env.Path?.startsWith("C:\\Tools")).toBe(true);
    expect("PATH" in env).toBe(false);
  });
});

describe("efk exec", () => {
  test("from source: runs fixture, passes stdio, exits with fixture code, fixture env omits BUN_BE_BUN", () => {
    const d = mkdtempSync(join(tmpdir(), "efk-exec-"));
    try {
      const fixture = join(d, "fixture.ts");
      writeFileSync(
        fixture,
        [
          'import { spawnSync } from "node:child_process";',
          'const r = spawnSync(process.execPath, ["--version"], { stdio: "inherit" });',
          'if (r.status !== 0) process.exit(r.status ?? 1);',
          'console.log(`BUN_BE_BUN=${process.env.BUN_BE_BUN === undefined ? "absent" : "present"}`);',
          'process.exit(Number(process.argv[2] ?? "0"));',
        ].join("\n"),
      );
      const cli = join(import.meta.dir, "../src/cli.ts");
      const r = spawnSync("bun", [cli, "exec", fixture, "3"], { encoding: "utf8" });
      expect(r.status).toBe(3);
      expect(r.stdout).toContain("BUN_BE_BUN=absent");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
