import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions, type ChildProcess } from "node:child_process";
import { dirname, win32 } from "node:path";

export type ShellLaunch = { file: string; args: string[]; windowsHide?: boolean };

export function shellLaunch(cmd: string, platform: NodeJS.Platform = process.platform): ShellLaunch {
  if (platform === "win32") return { file: "cmd.exe", args: ["/d", "/s", "/c", cmd], windowsHide: true };
  return { file: "/bin/sh", args: ["-c", cmd] };
}

export function runShell(cmd: string, opts: (SpawnSyncOptions & { platform?: NodeJS.Platform }) = {}): ReturnType<typeof spawnSync> {
  const { platform, ...rest } = opts;
  const sh = shellLaunch(cmd, platform);
  return spawnSync(sh.file, sh.args, { ...rest, windowsHide: sh.windowsHide ?? rest.windowsHide });
}

export function spawnShell(cmd: string, opts: (SpawnOptions & { platform?: NodeJS.Platform }) = {}): ChildProcess {
  const { platform, ...rest } = opts;
  const sh = shellLaunch(cmd, platform);
  return spawn(sh.file, sh.args, { ...rest, windowsHide: sh.windowsHide ?? rest.windowsHide });
}

export function pathLookupCommand(bin: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `where ${JSON.stringify(bin)}` : `command -v ${JSON.stringify(bin)}`;
}

export function pathVarKey(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path");
  if (key) return key;
  return platform === "win32" ? "Path" : "PATH";
}

export function withEfkBinOnPath(env: Record<string, string>, opts: { platform?: NodeJS.Platform; execPath?: string } = {}): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  const key = pathVarKey(env, platform);
  const execPath = opts.execPath ?? process.execPath;
  const dir = platform === "win32" ? win32.dirname(execPath) : dirname(execPath);
  const cur = env[key];
  const sep = platform === "win32" ? ";" : ":";
  return { ...env, [key]: cur ? `${dir}${sep}${cur}` : dir };
}
