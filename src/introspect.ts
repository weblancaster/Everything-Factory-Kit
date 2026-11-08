import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Envelope } from "./events";

export type RunFiles = { capsule: number; worker_log: number; failed_checks: string[]; failed_criteria: string[] };
export type RunRow = {
  run_id: string;
  task_id: string | null;
  plan_id: string | null;
  attempt: number | null;
  claimed_ts: string;
  harness: string | null;
  model: string | null;
  outcome: string | null;
  duration_ms: number | null;
  capsule_bytes: number | null;
  worker_log_bytes: number | null;
  failed_checks: string[];
  failed_criteria: string[];
  error_code: string | null;
};
export type Cluster = { key: string; count: number; runs: string[] };

const OUTCOMES = new Set(["verified_pass", "verified_fail", "RESULT_INVALID", "CLAIM_EXPIRED", "review_failed", "TAMPER_DETECTED"]);

export function runRows(events: readonly Envelope[], files: Readonly<Record<string, RunFiles>>): RunRow[] {
  const rows = new Map<string, RunRow>();

  for (const e of events) {
    if (!e.run_id) continue;

    let row = rows.get(e.run_id);
    if (!row) {
      if (e.event !== "claimed") continue;
      const f = files[e.run_id];
      row = {
        run_id: e.run_id,
        task_id: e.task_id,
        plan_id: e.plan_id,
        attempt: e.attempt,
        claimed_ts: e.ts,
        harness: e.harness,
        model: e.model,
        outcome: null,
        duration_ms: null,
        capsule_bytes: f?.capsule ?? null,
        worker_log_bytes: f?.worker_log ?? null,
        failed_checks: f?.failed_checks ?? [],
        failed_criteria: f?.failed_criteria ?? [],
        error_code: null,
      };
      rows.set(e.run_id, row);
      continue;
    }

    row.harness ??= e.harness;
    row.model ??= e.model;

    if (e.event === "submitted" || OUTCOMES.has(e.event)) {
      row.duration_ms = e.duration_ms ?? row.duration_ms;
    }

    if (OUTCOMES.has(e.event)) {
      row.outcome = e.event;
      if (e.event === "verified_pass") row.error_code = null;
      else row.error_code = e.error_code ?? row.error_code;
    }
  }

  return [...rows.values()];
}

export function clusters(rows: readonly RunRow[]): Cluster[] {
  const grouped = new Map<string, string[]>();
  const add = (key: string, runId: string) => grouped.set(key, [...(grouped.get(key) ?? []), runId]);

  for (const row of rows) {
    if (row.outcome === "verified_pass" || row.outcome === null) continue;

    const checks = new Set(row.failed_checks);
    const criteria = new Set(row.failed_criteria);

    for (const check of checks) add(`check:${check}`, row.run_id);
    for (const criterion of criteria) add(`criterion:${criterion}`, row.run_id);
    if (row.error_code) add(`error:${row.error_code}`, row.run_id);
    if (checks.size + criteria.size === 0 && !row.error_code) add(`outcome:${row.outcome}`, row.run_id);
  }

  return [...grouped.entries()]
    .map(([key, runs]) => ({ key, count: runs.length, runs }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

const size = (path: string) => (existsSync(path) ? statSync(path).size : 0);

export function readRunFiles(runsDir: string): Record<string, RunFiles> {
  const out: Record<string, RunFiles> = {};
  if (!existsSync(runsDir)) return out;

  for (const run of readdirSync(runsDir).sort()) {
    const dir = join(runsDir, run);
    const st = statSync(dir, { throwIfNoEntry: false });
    if (!st?.isDirectory()) continue;

    let failed_checks: string[] = [];
    let failed_criteria: string[] = [];
    const verdictPath = join(dir, "verdict.json");

    if (existsSync(verdictPath)) {
      try {
        const verdict = JSON.parse(readFileSync(verdictPath, "utf8")) as {
          l1?: { id?: string; code?: number }[];
          l2?: { id?: string; score?: number }[];
        };
        failed_checks = (verdict.l1 ?? [])
          .filter((c) => typeof c.id === "string" && c.code !== 0)
          .map((c) => c.id as string);
        failed_criteria = (verdict.l2 ?? [])
          .filter((c) => typeof c.id === "string" && c.score !== 1)
          .map((c) => c.id as string);
      } catch {
        failed_checks = [];
        failed_criteria = [];
      }
    }

    out[run] = {
      capsule: size(join(dir, "capsule.md")),
      worker_log: size(join(dir, "worker.log")),
      failed_checks,
      failed_criteria,
    };
  }

  return out;
}
