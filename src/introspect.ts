import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Envelope } from "./events";
import { MIN_CLUSTER } from "./improve";

export type RunFiles = {
  capsule: number;
  worker_log: number;
  failed_checks: string[];
  failed_criteria: string[];
  check_signatures?: Record<string, string>;
};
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
  check_signatures: Record<string, string>;
  error_code: string | null;
};
export type Cluster = { key: string; count: number; runs: string[]; last_ts: string; stale: boolean };

const OUTCOMES = new Set(["checkpoint_passed", "verified_pass", "verified_fail", "RESULT_INVALID", "CLAIM_EXPIRED", "review_failed", "TAMPER_DETECTED"]);
const ERROR_LINE = /^(\w*Error|error): /;
const ANSI = /\x1b\[[0-9;]*m/g;
const STALE_AFTER = 3;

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
        check_signatures: f?.check_signatures ?? {},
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
      row.outcome = e.event === "checkpoint_passed" ? "checkpoint_pass" : e.event;
      if (e.event === "verified_pass" || e.event === "checkpoint_passed") row.error_code = null;
      else row.error_code = e.error_code ?? row.error_code;
    }
  }

  return [...rows.values()];
}

const normalizeLine = (line: string): string => line.replace(/\r/g, "").replace(ANSI, "").trimEnd();

const normalizeSignature = (s: string): string => s.replaceAll("|", "/").trim().slice(0, 120);

function signatureFromLog(log: string): string {
  const lines = log.split("\n").map(normalizeLine);

  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "# Unhandled error between tests") continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (ERROR_LINE.test(lines[j] ?? "")) return normalizeSignature(lines[j] as string);
    }
  }

  for (const line of lines) {
    if (!line.startsWith("(fail) ")) continue;
    const text = line.slice("(fail) ".length).replace(/ \[\d+(?:\.\d+)?ms\]$/, "");
    return normalizeSignature(text);
  }

  for (const line of lines) {
    if (ERROR_LINE.test(line)) return normalizeSignature(line);
  }

  return "unknown";
}

const size = (path: string) => (existsSync(path) ? statSync(path).size : 0);

export function clusters(rows: readonly RunRow[], opts?: { includeStale?: boolean; allRows?: readonly RunRow[] }): Cluster[] {
  const grouped = new Map<string, { runs: string[]; last_ts: string }>();
  const add = (key: string, runId: string, claimedTs: string) => {
    const prev = grouped.get(key);
    if (!prev) {
      grouped.set(key, { runs: [runId], last_ts: claimedTs });
      return;
    }
    grouped.set(key, { runs: [...prev.runs, runId], last_ts: prev.last_ts > claimedTs ? prev.last_ts : claimedTs });
  };

  for (const row of rows) {
    if (row.outcome === "verified_pass" || row.outcome === "checkpoint_pass" || row.outcome === null) continue;

    const checks = new Set(row.failed_checks);
    const criteria = new Set(row.failed_criteria);

    for (const check of checks) {
      const sig = row.check_signatures?.[check] ?? "unknown";
      add(`check:${check}: ${sig}`, row.run_id, row.claimed_ts);
    }
    for (const criterion of criteria) add(`criterion:${criterion}`, row.run_id, row.claimed_ts);
    if (row.error_code) add(`error:${row.error_code}`, row.run_id, row.claimed_ts);
    if (checks.size + criteria.size === 0 && !row.error_code) add(`outcome:${row.outcome}`, row.run_id, row.claimed_ts);
  }

  const allRows = opts?.allRows ?? rows;
  const passTimes = allRows
    .filter((r) => r.outcome === "verified_pass" || r.outcome === "checkpoint_pass")
    .map((r) => Date.parse(r.claimed_ts))
    .filter((n) => !Number.isNaN(n));

  return [...grouped.entries()]
    .map(([key, entry]) => {
      const lastTsMs = Date.parse(entry.last_ts);
      const passAfter = Number.isNaN(lastTsMs) ? 0 : passTimes.filter((ms) => ms > lastTsMs).length;
      const stale = passAfter >= STALE_AFTER;
      return { key, count: entry.runs.length, runs: entry.runs, last_ts: entry.last_ts, stale };
    })
    .filter((c) => opts?.includeStale || !c.stale)
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function scorerClusters(events: readonly Envelope[]): Cluster[] {
  const grouped = new Map<string, { runs: Set<string>; last_ts: string }>();

  for (const e of events) {
    if (e.event !== "scored" || e.flagged !== true || e.scorer_id === null || e.run_id === null) continue;
    const key = `scorer:${e.scorer_id}`;
    const prev = grouped.get(key) ?? { runs: new Set<string>(), last_ts: e.ts };
    prev.runs.add(e.run_id);
    if (e.ts > prev.last_ts) prev.last_ts = e.ts;
    grouped.set(key, prev);
  }

  return [...grouped.entries()]
    .map(([key, row]) => ({ key, count: row.runs.size, runs: [...row.runs].sort(), last_ts: row.last_ts, stale: false }))
    .filter((c) => c.count >= MIN_CLUSTER)
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

export function readRunFiles(runsDir: string): Record<string, RunFiles> {
  const out: Record<string, RunFiles> = {};
  if (!existsSync(runsDir)) return out;

  for (const run of readdirSync(runsDir).sort()) {
    const dir = join(runsDir, run);
    const st = statSync(dir, { throwIfNoEntry: false });
    if (!st?.isDirectory()) continue;

    let failed_checks: string[] = [];
    let failed_criteria: string[] = [];
    const check_signatures: Record<string, string> = {};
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

    for (const check of new Set(failed_checks)) {
      try {
        const log = readFileSync(join(dir, `${check}.log`), "utf8");
        check_signatures[check] = signatureFromLog(log);
      } catch {
        check_signatures[check] = "unknown";
      }
    }

    out[run] = {
      capsule: size(join(dir, "capsule.md")),
      worker_log: size(join(dir, "worker.log")),
      failed_checks,
      failed_criteria,
      check_signatures,
    };
  }

  return out;
}
