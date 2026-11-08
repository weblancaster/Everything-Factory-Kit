import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";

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

/**
 * Runs `sh -c cmd` in its own process group with stdin = /dev/null and a hard wall clock.
 * On timeout: SIGTERM the whole group, SIGKILL after graceMs. Resolves once the shell has exited.
 */
export function runWorker(o: { cmd: string; cwd: string; env: Record<string, string>; timeoutMs: number; graceMs?: number; logPath?: string }): Promise<WorkerResult> {
  const out = o.logPath ? openSync(o.logPath, "a") : "ignore";
  return new Promise((done) => {
    const child = spawn("/bin/sh", ["-c", o.cmd], { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", out, out] });
    const pgid = child.pid;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (pgid) process.kill(-pgid, sig);
      } catch {
        /* group already gone */
      }
    };
    let timedOut = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const soft = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      hard = setTimeout(() => killGroup("SIGKILL"), o.graceMs ?? 5000);
    }, o.timeoutMs);
    const finish = (code: number | null) => {
      clearTimeout(soft);
      if (hard) clearTimeout(hard);
      killGroup("SIGKILL"); // stragglers that outlived the shell
      if (typeof out === "number") closeSync(out);
      done({ code, timedOut });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code));
  });
}
