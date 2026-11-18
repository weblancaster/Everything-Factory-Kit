import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";

export type MetricParts = { integer: string; fraction: string; unit: string } | null;

/** Number contract (plan "Metric"): en-US grouping, fixed digits, U+2212 minus, no compaction, -0 → 0. */
/** Unit suffix: rate units ("/h") attach without a space; others get one ("17 tasks", "92.4 %"). */
export const unitSuffix = (u: string) => (u ? (u.startsWith("/") ? u : ` ${u}`) : "");

export function formatMetric(value: number | null, fractionDigits = 1, unit = ""): MetricParts {
  if (value === null || !Number.isFinite(value)) return null;
  const s = new Intl.NumberFormat("en-US", { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }).format(value);
  const negative = s.startsWith("-") && /[1-9]/.test(s);
  const body = s.replace(/^-/, "");
  const dot = body.indexOf(".");
  const integer = dot === -1 ? body : body.slice(0, dot);
  return { integer: (negative ? "\u2212" : "") + integer, fraction: dot === -1 ? "" : body.slice(dot), unit };
}

const shell = cva("flex min-w-0 flex-col gap-1", {
  variants: { variant: { plain: "", card: "rounded-lg bg-card p-4 shadow-1" } },
  defaultVariants: { variant: "plain" },
});

export type MetricProps = {
  value: number | null;
  fractionDigits?: 0 | 1 | 2 | 3;
  unit?: string;
  label: string;
  variant?: "plain" | "card";
  state?: "default" | "loading" | "error";
  className?: string;
};

export function Metric({ value, fractionDigits = 1, unit, label, variant, state = "default", className }: MetricProps) {
  const parts = state === "default" ? formatMetric(value, fractionDigits, unit) : null;
  return (
    <div className={cn(shell({ variant }), className)} aria-busy={state === "loading" ? true : undefined}>
      <span title={label} className="truncate text-label text-ink-2">{label}</span>
      {state === "loading" ? (
        <span data-skeleton className="skeleton block h-12 w-32 rounded-sm bg-panel" />
      ) : parts ? (
        <span className="text-metric leading-tight font-semibold tracking-tight text-ink tabular-nums">
          <span data-part="integer">{parts.integer}</span>
          <span className="text-heading font-medium text-ink-2"><span data-part="fraction">{parts.fraction}</span>{parts.unit && <>{parts.unit.startsWith("/") ? "" : " "}<span data-part="unit">{parts.unit}</span></>}</span>
        </span>
      ) : (
        <span aria-label={`${label}: no data`} className="text-metric leading-tight font-semibold text-ink-2">—</span>
      )}
      {state === "error" && <span className="text-caption text-bad-ink">Unavailable</span>}
    </div>
  );
}
