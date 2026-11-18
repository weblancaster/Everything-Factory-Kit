import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useOverview, type OverviewError } from "@/overview";
import { inTauri } from "@/runtime";
import { OverviewView } from "./Overview";
import { BoardView, boardHash } from "./Board";
import type { Overview, StageId } from "@/overview";
import { EMPTY, FULL, PARTIAL } from "./overview.fixtures";

type BoardRoute = { stage: StageId | null } | null;

const openStage = (id: StageId) => { window.location.hash = boardHash(id); };
const backToOverview = () => { window.location.hash = "#overview"; };

type FactoryRow = { id: string; name: string; valid: boolean; missing: boolean };

/** First usable factory from the Rust registry (picker is a later unit). */
export function pickFactory(rows: FactoryRow[]): FactoryRow | null {
  return rows.find((r) => r.valid && !r.missing) ?? null;
}

function LiveOverview({ factory, board }: { factory: FactoryRow; board: BoardRoute }) {
  const q = useOverview(factory.id);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  const staleMinutes = q.dataUpdatedAt ? Math.max(0, Math.floor((now - q.dataUpdatedAt) / 60000)) : 0;
  if (board) return <BoardView stage={board.stage} data={q.data} error={q.error as OverviewError | null} loading={q.isPending} onBack={backToOverview} />;
  return (
    <OverviewView
      onSelectStage={openStage}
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

/** Preview payload for the browser board (`#board?stage=<id>&state=<name>`). */
export function previewData(state: string): Overview | undefined {
  const p = previewProps(state);
  return "data" in p ? p.data : undefined;
}

export function OverviewScreen({ previewState, board = null }: { previewState: string; board?: BoardRoute }) {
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
  if (!tauri) {
    if (board) return <BoardView stage={board.stage} onBack={backToOverview} data={previewData(previewState)} />;
    return <OverviewView onSelectStage={openStage} factoryName="Browser preview" onRetry={() => undefined} onInstallDaemon={() => undefined} {...previewProps(previewState)} />;
  }
  if (factory) return <LiveOverview factory={factory} board={board} />;
  return <OverviewView error={err} loading={!err} onRetry={() => window.location.reload()} />;
}
