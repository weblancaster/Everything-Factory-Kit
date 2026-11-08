import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { spawnShell } from "./shell";

export type WorkerResult = { code: number | null; timedOut: boolean };

/** Single-quotes a value for safe interpolation into a `sh -c` command. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export type InterpolateVars = {
  capsule_path: string;
  run_dir: string;
  artifacts_dir: string;
  root: string;
  model: string;
};

export function interpolate(cmd: string, vars: InterpolateVars): string {
  return cmd.replace(/\{(capsule_path|run_dir|artifacts_dir|root|model)\}/g, (_m, k: keyof InterpolateVars) => shq(vars[k]));
}

/** Env for a worker: exactly the allowlisted names present in the parent env, plus efk's own EFK_* vars. */
export function filterEnv(parent: NodeJS.ProcessEnv, allow: readonly string[], extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const n of allow) {
    const v = parent[n];
    if (v !== undefined) env[n] = v;
  }
  return { ...env, ...extra };
}

export function killProcessTree(
  pid: number | undefined,
  sig: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  spawnSyncFn: (command: string, args: readonly string[], options: { stdio: "ignore"; windowsHide: true }) => unknown = spawnSync,
): void {
  if (!pid) return;
  if (platform === "win32") {
    spawnSyncFn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    /* group already gone */
  }
}

/**
 * Runs a shell command in its own process group with stdin ignored and a hard wall clock.
 * On timeout: SIGTERM the whole group, SIGKILL after graceMs. Resolves once the shell has exited.
 */
export function runWorker(o: { cmd: string; cwd: string; env: Record<string, string>; timeoutMs: number; graceMs?: number; logPath?: string; platform?: NodeJS.Platform }): Promise<WorkerResult> {
  const out = o.logPath ? openSync(o.logPath, "a") : "ignore";
  const platform = o.platform ?? process.platform;
  return new Promise((done) => {
    const child = spawnShell(o.cmd, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", out, out], platform });
    let timedOut = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const soft = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, "SIGTERM", platform);
      hard = setTimeout(() => killProcessTree(child.pid, "SIGKILL", platform), o.graceMs ?? 5000);
    }, o.timeoutMs);
    const finish = (code: number | null) => {
      clearTimeout(soft);
      if (hard) clearTimeout(hard);
      killProcessTree(child.pid, "SIGKILL", platform); // stragglers that outlived the shell
      if (typeof out === "number") closeSync(out);
      done({ code, timedOut });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code));
  });
}
