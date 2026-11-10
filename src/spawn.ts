import { closeSync, openSync } from "node:fs";
import { killProcessTree, spawnShell } from "./shell";

export type WorkerResult = { code: number | null; timedOut: boolean; aborted: boolean };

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
 * Runs one platform shell command in its own process group with stdin = /dev/null and a hard wall clock.
 * On timeout: terminate the process tree; on POSIX SIGTERM then SIGKILL after graceMs.
 */
export function runWorker(o: { cmd: string; cwd: string; env: Record<string, string>; timeoutMs: number; graceMs?: number; logPath?: string; platform?: NodeJS.Platform; signal?: AbortSignal }): Promise<WorkerResult> {
  const out = o.logPath ? openSync(o.logPath, "a") : "ignore";
  return new Promise((done) => {
    const platform = o.platform ?? process.platform;
    const child = spawnShell(o.cmd, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", out, out], platform });
    const pgid = child.pid;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (pgid) killProcessTree(pgid, sig, { platform });
      } catch {
        /* group already gone */
      }
    };
    let timedOut = false;
    let aborted = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const terminate = (why: "timeout" | "abort") => {
      if (why === "timeout") timedOut = true;
      if (why === "abort") aborted = true;
      killGroup("SIGTERM");
      if (!hard) hard = setTimeout(() => killGroup("SIGKILL"), o.graceMs ?? 5000);
    };
    const soft = setTimeout(() => terminate("timeout"), o.timeoutMs);
    const onAbort = () => terminate("abort");
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null) => {
      clearTimeout(soft);
      if (hard) clearTimeout(hard);
      if (o.signal) o.signal.removeEventListener("abort", onAbort);
      killGroup("SIGKILL"); // stragglers that outlived the shell
      if (typeof out === "number") closeSync(out);
      done({ code, timedOut, aborted });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code));
  });
}
