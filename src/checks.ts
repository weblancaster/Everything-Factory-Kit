import type { Check } from "./config";
import { prependOwnExecDirToPath, rewriteSelfEfkCommand, runShell } from "./shell";

export type CheckResult = { id: string; code: number; timedOut: boolean };

/** Runs one deterministic check. Exit 0 within timeout_sec = pass; a timeout is never a pass. */
export function runCheck(check: Check, cwd: string, env: Record<string, string>): CheckResult {
  const baseEnv = { ...process.env, ...env };
  const r = runShell(rewriteSelfEfkCommand(check.command), {
    cwd,
    env: prependOwnExecDirToPath(baseEnv),
    timeout: check.timeout_sec * 1000,
    stdio: "ignore",
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { id: check.id, code: timedOut ? 124 : (r.status ?? 1), timedOut };
}

/** Zero checks is a failure: a gate that runs nothing must not report success (ported from gate-core). */
export function runChecks(checks: readonly Check[], cwd: string, env: Record<string, string>): CheckResult[] {
  if (checks.length === 0) return [{ id: "(none)", code: 1, timedOut: false }];
  return checks.map((c) => runCheck(c, cwd, env));
}
