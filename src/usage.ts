import { existsSync, readFileSync } from "node:fs";
import type { Envelope } from "./events";
import { EfkError } from "./errors";

export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  source: "harness" | "estimate" | "self";
};

const SHAPE = "usage must be {input_tokens, output_tokens, cost_usd, source}";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseUsage(raw: unknown): Usage | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) throw new EfkError("RESULT_INVALID", SHAPE);

  const inputTokens = raw.input_tokens;
  const outputTokens = raw.output_tokens;
  const costUsd = raw.cost_usd;
  const source = raw.source;

  if (typeof inputTokens !== "number" || !Number.isInteger(inputTokens) || inputTokens < 0) throw new EfkError("RESULT_INVALID", SHAPE);
  if (typeof outputTokens !== "number" || !Number.isInteger(outputTokens) || outputTokens < 0) throw new EfkError("RESULT_INVALID", SHAPE);
  if (costUsd !== null && (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0)) throw new EfkError("RESULT_INVALID", SHAPE);
  if (source !== "harness" && source !== "estimate" && source !== "self") throw new EfkError("RESULT_INVALID", SHAPE);

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_usd: costUsd as number | null,
    source,
  };
}

export type SpendWindow = {
  day_key: string;
  iso_week_key: string;
  day_usd: number;
  week_usd: number;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** ISO week in local time, formatted as YYYY-Www (example: 2026-W03). */
export function isoWeekKeyLocal(d: Date): string {
  const weekday = d.getDay() === 0 ? 7 : d.getDay();
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  thursday.setDate(thursday.getDate() + (4 - weekday));
  const year = thursday.getFullYear();
  const jan4 = new Date(year, 0, 4);
  const jan4Weekday = jan4.getDay() === 0 ? 7 : jan4.getDay();
  const week1Thursday = new Date(year, 0, 4);
  week1Thursday.setDate(week1Thursday.getDate() + (4 - jan4Weekday));
  const diffDays = Math.round((thursday.getTime() - week1Thursday.getTime()) / 86_400_000);
  const week = Math.floor(diffDays / 7) + 1;
  return `${year}-W${pad2(week)}`;
}

export function spendInCurrentWindows(events: readonly Envelope[], now: Date): SpendWindow {
  const day_key = localDayKey(now);
  const iso_week_key = isoWeekKeyLocal(now);
  let day_usd = 0;
  let week_usd = 0;
  for (const e of events) {
    if (typeof e.cost_usd !== "number" || !Number.isFinite(e.cost_usd)) continue;
    const ts = new Date(e.ts);
    if (Number.isNaN(ts.getTime())) continue;
    if (localDayKey(ts) === day_key) day_usd += e.cost_usd;
    if (isoWeekKeyLocal(ts) === iso_week_key) week_usd += e.cost_usd;
  }
  return { day_key, iso_week_key, day_usd, week_usd };
}

export function usageFromPiLog(path: string, fromOffset = 0): Usage | null {
  if (!existsSync(path)) return null;

  const bytes = readFileSync(path);
  const sliced = bytes.subarray(Math.max(0, fromOffset));
  const text = sliced.toString("utf8");

  let input = 0;
  let output = 0;
  let cost: number | null = null;
  let count = 0;
  let allProvider = true;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObj(parsed) || parsed.type !== "message_end" || !isObj(parsed.message) || parsed.message.role !== "assistant") continue;
    const usage = parsed.message.usage;
    if (!isObj(usage)) continue;

    const inputValue = Number(usage.input ?? 0);
    const cacheReadValue = Number(usage.cacheRead ?? 0);
    const cacheWriteValue = Number(usage.cacheWrite ?? 0);
    const outTokens = Number(usage.output ?? 0);
    if (
      !Number.isFinite(inputValue) || inputValue < 0
      || !Number.isFinite(cacheReadValue) || cacheReadValue < 0
      || !Number.isFinite(cacheWriteValue) || cacheWriteValue < 0
      || !Number.isFinite(outTokens) || outTokens < 0
    ) continue;

    input += inputValue + cacheReadValue + cacheWriteValue;
    output += outTokens;
    count += 1;

    const costObj = isObj(usage.cost) ? usage.cost : null;
    const total = costObj?.total;
    if (Number.isFinite(total) && (total as number) >= 0) cost = (cost ?? 0) + (total as number);

    if (costObj?.totalFromProvider !== true) allProvider = false;
  }

  if (count === 0) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    cost_usd: cost,
    source: allProvider ? "harness" : "estimate",
  };
}
