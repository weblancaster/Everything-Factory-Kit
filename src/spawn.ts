import { closeSync, openSync, writeSync } from "node:fs";
import { killProcessTree, spawnShell } from "./shell";
import { createWorkerLogFilter } from "./worker-log-filter";

export type WorkerResult = { code: number | null; timedOut: boolean; stopped: boolean };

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
export function runWorker(o: { cmd: string; cwd: string; env: Record<string, string>; timeoutMs: number; graceMs?: number; logPath?: string; platform?: NodeJS.Platform; shouldStop?: () => boolean; onSpawnPid?: (pid: number) => void }): Promise<WorkerResult> {
  const out = o.logPath ? openSync(o.logPath, "a") : "ignore";
  return new Promise((done) => {
    const platform = o.platform ?? process.platform;
    const child = spawnShell(o.cmd, { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", typeof out === "number" ? "pipe" : out, out], platform });
    // stdout goes through the log filter (drops tool_execution_update); stderr is written to the log unfiltered.
    const filter = typeof out === "number" ? createWorkerLogFilter() : undefined;
    const writeLog = (text: string) => {
      if (typeof out !== "number" || !text) return;
      try {
        writeSync(out, text);
      } catch {
        /* log is best-effort */
      }
    };
    if (filter) child.stdout?.on("data", (chunk: Buffer) => writeLog(filter.push(chunk.toString())));
    const pgid = child.pid;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (pgid) killProcessTree(pgid, sig, { platform });
      } catch {
        /* group already gone */
      }
    };
    let timedOut = false;
    let stopped = false;
    let stopping = false;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const terminate = (markStopped: boolean) => {
      if (stopping) return;
      stopping = true;
      if (markStopped) stopped = true;
      killGroup("SIGTERM");
      hard = setTimeout(() => killGroup("SIGKILL"), o.graceMs ?? 5000);
    };
    const soft = setTimeout(() => {
      timedOut = true;
      terminate(false);
    }, o.timeoutMs);
    const poll = setInterval(() => {
      if (!o.shouldStop) return;
      try {
        if (o.shouldStop()) terminate(true);
      } catch {
        /* ignore shouldStop errors */
      }
    }, 2000);
    const finish = (code: number | null) => {
      clearTimeout(soft);
      clearInterval(poll);
      if (hard) clearTimeout(hard);
      killGroup("SIGKILL"); // stragglers that outlived the shell
      if (filter) writeLog(filter.flush());
      if (typeof out === "number") closeSync(out);
      done({ code, timedOut, stopped });
    };
    if (child.pid) o.onSpawnPid?.(child.pid);
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code));
  });
}
