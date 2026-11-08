import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathVarKey, shellLaunch, withEfkBinOnPath } from "../src/shell";
import { killProcessTree } from "../src/spawn";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

describe("portable runtime shell helpers", () => {
  test("shellLaunch uses cmd.exe on win32 and /bin/sh on posix", () => {
    expect(shellLaunch("echo hi", "win32")).toEqual({ file: "cmd.exe", args: ["/d", "/s", "/c", "echo hi"], windowsHide: true });
    expect(shellLaunch("echo hi", "darwin")).toEqual({ file: "/bin/sh", args: ["-c", "echo hi"] });
  });

  test("win32 kill uses taskkill /T /F /PID", () => {
    let cmdSeen = "";
    let argsSeen: string[] = [];
    let hideSeen: boolean | undefined;
    killProcessTree(1234, "SIGTERM", "win32", (cmd, args, opts) => {
      cmdSeen = cmd;
      argsSeen = [...args];
      hideSeen = opts.windowsHide;
    });
    expect(cmdSeen).toBe("taskkill");
    expect(argsSeen).toEqual(["/T", "/F", "/PID", "1234"]);
    expect(hideSeen).toBe(true);
  });

  test("PATH prepend puts efk executable directory first", () => {
    const out = withEfkBinOnPath({ PATH: "/usr/bin:/bin" }, { execPath: "/opt/efk/bin/efk" });
    expect(out.PATH).toBe("/opt/efk/bin:/usr/bin:/bin");
  });

  test("PATH key case is preserved (Path on win32)", () => {
    const out = withEfkBinOnPath({ Path: "C:\\Windows\\System32" }, { platform: "win32", execPath: "C:\\Apps\\efk\\efk.exe" });
    expect(pathVarKey(out, "win32")).toBe("Path");
    expect(out.Path).toBe("C:\\Apps\\efk;C:\\Windows\\System32");
  });
});

describe("efk exec", () => {
  test("runs a script with efk runtime, forwards stdio, and exits with script code", () => {
    const dir = mkdtempSync(join(tmpdir(), "efk-exec-"));
    const script = join(dir, "fixture.ts");
    writeFileSync(script, `
import { spawnSync } from "node:child_process";
const code = Number(process.argv[2] ?? "0");
const v = spawnSync(process.execPath, ["--version"], { encoding: "utf8" });
console.log("fixture-code=" + code);
console.log("fixture-bunbe=" + String(process.env.BUN_BE_BUN));
console.log("fixture-version=" + (v.stdout ?? "").trim());
process.exit(code);
`);
    try {
      const r = spawnSync("bun", [CLI, "exec", script, "3"], { cwd: ROOT, encoding: "utf8" });
      expect(r.status).toBe(3);
      expect(r.stdout).toContain("fixture-code=3");
      expect(r.stdout).toContain("fixture-bunbe=undefined");
      expect(r.stdout).toContain("fixture-version=");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
