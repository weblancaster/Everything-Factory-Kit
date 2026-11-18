import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useOverview, type OverviewError } from "@/overview";
import { inTauri } from "@/runtime";
import { OverviewView } from "./Overview";
import { EMPTY, FULL, PARTIAL } from "./overview.fixtures";

type FactoryRow = { id: string; name: string; valid: boolean; missing: boolean };

/** First usable factory from the Rust registry (picker is a later unit). */
export function pickFactory(rows: FactoryRow[]): FactoryRow | null {
  return rows.find((r) => r.valid && !r.missing) ?? null;
}

function LiveOverview({ factory }: { factory: FactoryRow }) {
  const q = useOverview(factory.id);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  const staleMinutes = q.dataUpdatedAt ? Math.max(0, Math.floor((now - q.dataUpdatedAt) / 60000)) : 0;
  return (
    <OverviewView
      factoryName={factory.name || factory.id}
      data={q.data}
      error={q.error as OverviewError | null}
      loading={q.isPending}
      stale={q.stale}
      staleMinutes={staleMinutes}
      onRetry={() => void q.refetch()}
      onInstallDaemon={() => void invoke("daemon_install", { id: factory.id }).then(() => q.refetch(), () => undefined)}
    />
  );
}

/** Browser preview: `#overview?state=full|empty|partial|loading|stale|error|notfactory`. */
export function previewProps(state: string) {
  switch (state) {
    case "empty": return { data: EMPTY };
    case "partial": return { data: PARTIAL };
    case "loading": return { loading: true };
    case "stale": return { data: FULL, stale: true, staleMinutes: 3 };
    case "error": return { error: { code: "NOT_INSTALLED", message: "efk not found" } };
    case "notfactory": return { error: { code: "NOT_A_FACTORY", message: "not a factory", remediation: "Run `efk init` in this folder." } };
    default: return { data: FULL };
  }
}

export function OverviewScreen({ previewState }: { previewState: string }) {
  const [factory, setFactory] = useState<FactoryRow | null | undefined>(undefined);
  const [err, setErr] = useState<OverviewError | null>(null);
  const tauri = inTauri();
  useEffect(() => {
    if (!tauri) return;
    invoke<{ factories: FactoryRow[] }>("factories").then(
      (r) => {
        const f = pickFactory(r.factories);
        setFactory(f);
        if (!f) setErr({ code: "FACTORY_UNKNOWN", message: "No registered factory" });
      },
      (e: unknown) => setErr(e && typeof e === "object" && "code" in e ? (e as OverviewError) : { code: "COMMAND_FAILED", message: String(e) }),
    );
  }, [tauri]);
  if (!tauri) return <OverviewView factoryName="Browser preview" onRetry={() => undefined} onInstallDaemon={() => undefined} {...previewProps(previewState)} />;
  if (factory) return <LiveOverview factory={factory} />;
  return <OverviewView error={err} loading={!err} onRetry={() => window.location.reload()} />;
}
