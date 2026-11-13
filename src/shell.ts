import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, win32 as pathWin32 } from "node:path";

export type ShellSpec = { file: string; args: string[]; windowsHide?: boolean };

export function shellSpec(cmd: string, platform: NodeJS.Platform = process.platform): ShellSpec {
  if (platform === "win32") return { file: "cmd.exe", args: ["/d", "/s", "/c", cmd], windowsHide: true };
  return { file: "/bin/sh", args: ["-c", cmd] };
}

export function runShell(cmd: string, opts: SpawnSyncOptions & { platform?: NodeJS.Platform } = {}) {
  const { platform = process.platform, ...rest } = opts;
  const s = shellSpec(cmd, platform);
  return spawnSync(s.file, s.args, { ...rest, windowsHide: s.windowsHide });
}

export function spawnShell(cmd: string, opts: SpawnOptions & { platform?: NodeJS.Platform } = {}) {
  const { platform = process.platform, ...rest } = opts;
  const s = shellSpec(cmd, platform);
  return spawn(s.file, s.args, { ...rest, windowsHide: s.windowsHide });
}

export function commandLookupCmd(bin: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `where ${JSON.stringify(bin)}` : `command -v ${JSON.stringify(bin)}`;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const cmdq = (s: string) => `"${s.replace(/"/g, '""')}"`;

export function isEmbeddedBunPath(p: string): boolean {
  return p.startsWith("/$bunfs/") || /(^|[\\/])~BUN([\\/]|$)/i.test(p);
}

export function isUsableEfkCliPath(p: string | undefined | null): p is string {
  if (!p) return false;
  if (isEmbeddedBunPath(p)) return false;
  return existsSync(p);
}

/** For source-mode runs/tests, expand a leading `efk` to this process's CLI entrypoint. */
export function rewriteSelfEfkCommand(cmd: string, platform: NodeJS.Platform = process.platform): string {
  const self = process.env.EFK_CLI_PATH;
  if (!isUsableEfkCliPath(self) || !/^\s*efk(?:\s|$)/.test(cmd)) return cmd;
  const invoke = platform === "win32" ? `${cmdq(process.execPath)} ${cmdq(self)}` : `${shq(process.execPath)} ${shq(self)}`;
  return cmd.replace(/^\s*efk(?=\s|$)/, invoke);
}

export function prependOwnExecDirToPath(
  env: NodeJS.ProcessEnv,
  o: { execPath?: string; platform?: NodeJS.Platform } = {},
): Record<string, string> {
  const platform = o.platform ?? process.platform;
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? (platform === "win32" ? "Path" : "PATH");
  const sep = platform === "win32" ? ";" : ":";
  const fullExecPath = o.execPath ?? process.execPath;
  const ownDir = platform === "win32" ? pathWin32.dirname(fullExecPath) : dirname(fullExecPath);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) out[k] = v;
  }
  const cur = out[key] ?? "";
  out[key] = cur ? `${ownDir}${sep}${cur}` : ownDir;
  return out;
}

export type KillSpec = { kind: "taskkill"; file: "taskkill"; args: ["/T", "/F", "/PID", string] } | { kind: "posix"; pid: number; signal: NodeJS.Signals };

export function killSpec(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): KillSpec {
  if (platform === "win32") return { kind: "taskkill", file: "taskkill", args: ["/T", "/F", "/PID", String(pid)] };
  return { kind: "posix", pid: -pid, signal };
}

export function killProcessTree(pid: number, signal: NodeJS.Signals, o: { platform?: NodeJS.Platform } = {}): void {
  const k = killSpec(pid, signal, o.platform ?? process.platform);
  if (k.kind === "taskkill") {
    spawnSync(k.file, k.args, { stdio: "ignore", windowsHide: true });
    return;
  }
  process.kill(k.pid, k.signal);
}

/** Minimal POSIX-like shell-words split: supports spaces, single/double quotes, and backslash escapes. */
export function splitShellWords(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "single" | "double" | null = null;
  let escape = false;
  const push = () => {
    if (cur !== "") out.push(cur);
    cur = "";
  };

  for (const ch of input) {
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (quote === "single") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === "double") {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      cur += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (ch === "'") {
      quote = "single";
      continue;
    }
    if (ch === '"') {
      quote = "double";
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    cur += ch;
  }

  if (escape || quote) throw new Error("unterminated shell word");
  push();
  return out;
}
