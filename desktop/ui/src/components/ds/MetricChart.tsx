import { cn } from "@/lib/utils";
import { formatMetric } from "./Metric";

export type ChartTone = "running" | "ok" | "accent-2" | "accent";
export type ChartPoint = { x: number; y: number; i: number };
export type ChartGeometry = { segments: ChartPoint[][]; last: ChartPoint | null };

const W = 120;
const H = 40;
const PAD = 4;

/** Plain-SVG line geometry. Null points break the line; a flat series sits at mid-height. */
export function chartGeometry(series: (number | null)[], w = W, h = H, pad = PAD): ChartGeometry {
  const vals = series.filter((v): v is number => v !== null && Number.isFinite(v));
  if (vals.length === 0) return { segments: [], last: null };
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const n = series.length;
  const x = (i: number) => (n === 1 ? w / 2 : pad + (i * (w - 2 * pad)) / (n - 1));
  const y = (v: number) => (max === min ? h / 2 : h - pad - ((v - min) * (h - 2 * pad)) / (max - min));
  const segments: ChartPoint[][] = [];
  let cur: ChartPoint[] = [];
  let last: ChartPoint | null = null;
  series.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (cur.length) segments.push(cur);
      cur = [];
      return;
    }
    last = { x: x(i), y: y(v), i };
    cur.push(last);
  });
  if (cur.length) segments.push(cur);
  return { segments, last };
}

const r = (n: number) => Math.round(n * 100) / 100;
export const linePath = (seg: ChartPoint[]) => seg.map((p, k) => `${k ? "L" : "M"}${r(p.x)} ${r(p.y)}`).join(" ");
const areaPath = (seg: ChartPoint[], h: number) =>
  `${linePath(seg)} L${r(seg[seg.length - 1].x)} ${h} L${r(seg[0].x)} ${h} Z`;

function fmt(v: number, digits: number, unit: string): string {
  const p = formatMetric(v, digits, unit);
  return p ? `${p.integer}${p.fraction}${p.unit ? ` ${p.unit}` : ""}` : "—";
}

/** "+5", "−2.3", "0" — signed delta with the metric's digits. */
export function formatDelta(delta: number | null, digits: number, unit = ""): string | null {
  const p = formatMetric(delta, digits, unit);
  if (!p) return null;
  const zero = !/[1-9]/.test(p.integer + p.fraction);
  const sign = zero || p.integer.startsWith("\u2212") ? "" : "+";
  return `${sign}${p.integer}${p.fraction}${p.unit}`;
}

/** Accessible name: "{label}, last 7 days, from X to Y" (first and last non-null points). */
export function chartLabel(label: string, series: (number | null)[], digits: number, unit = ""): string {
  const vals = series.filter((v): v is number => v !== null && Number.isFinite(v));
  if (vals.length === 0) return `${label}, last 7 days, no data`;
  return `${label}, last 7 days, from ${fmt(vals[0], digits, unit)} to ${fmt(vals[vals.length - 1], digits, unit)}`;
}

// Accents are strokes/fills only, never text (T7).
const STROKE: Record<ChartTone, string> = { running: "stroke-running", ok: "stroke-ok", "accent-2": "stroke-accent-2", accent: "stroke-accent" };
const FILL: Record<ChartTone, string> = { running: "fill-running-fill", ok: "fill-ok-fill", "accent-2": "fill-accent-2-fill", accent: "fill-accent-fill" };

export type MetricChartProps = {
  label: string;
  value: number | null;
  series: (number | null)[];
  delta: number | null;
  tone: ChartTone;
  fractionDigits?: 0 | 1 | 2;
  unit?: string;
  deltaUnit?: string;
  loading?: boolean;
  className?: string;
};

/** Metric + 7-point line chart (area fill, end dot, 7d delta, "Last 7 days"). No axes. */
export function MetricChart({ label, value, series, delta, tone, fractionDigits = 0, unit = "", deltaUnit = "", loading, className }: MetricChartProps) {
  const parts = loading ? null : formatMetric(value, fractionDigits, unit);
  const d = loading ? null : formatDelta(delta, fractionDigits, deltaUnit);
  const g = chartGeometry(loading ? [] : series);
  return (
    <div data-metric-chart={label} aria-busy={loading ? true : undefined} className={cn("flex min-w-0 flex-col gap-2 rounded-lg bg-card p-4 shadow-1", className)}>
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <span title={label} className="truncate text-label text-ink-2">{label}</span>
        {d && <span data-delta className="shrink-0 text-caption text-ink-2 tabular-nums">{d} 7d</span>}
      </div>
      {parts ? (
        <span data-value title={`${parts.integer}${parts.fraction}${parts.unit ? ` ${parts.unit}` : ""}`} className={cn("min-w-0 leading-tight font-semibold tracking-tight break-all text-ink tabular-nums", parts.integer.length > 6 ? "text-heading" : "text-title")}>
          {parts.integer}
          <span className="text-body font-medium text-ink-2">{parts.fraction}{parts.unit && ` ${parts.unit}`}</span>
        </span>
      ) : loading ? (
        <span data-skeleton className="skeleton block h-8 w-24 rounded-sm bg-panel" />
      ) : (
        <span data-value aria-label={`${label}: no data`} className="text-title leading-tight font-semibold text-ink-2">—</span>
      )}
      <svg role="img" aria-label={loading ? `${label}, loading` : chartLabel(label, series, fractionDigits, unit)} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-12 w-full overflow-visible">
        {g.segments.map((seg, k) => (
          <g key={k}>
            {seg.length > 1 && <path data-area d={areaPath(seg, H)} className={FILL[tone]} stroke="none" />}
            {seg.length > 1 && <path data-line d={linePath(seg)} fill="none" className={STROKE[tone]} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
          </g>
        ))}
        {g.last && <circle data-end cx={r(g.last.x)} cy={r(g.last.y)} r="2.5" className={cn("fill-card", STROKE[tone])} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
      </svg>
      <span className="text-caption text-ink-2">{g.segments.length || loading ? "Last 7 days" : "Last 7 days · no data"}</span>
    </div>
  );
}
