import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { FactorySwitcher } from "@/components/ds/FactorySwitcher";
import { REASON_COPY } from "@/components/ds/FactoryRow";
import { FailureStreak, useOverview, type OverviewError } from "@/overview";
import { inTauri } from "@/runtime";
import { factoriesQueryOptions, factoryName, isUsable, listOverviewOptions, toRowModel, type FactoryRow } from "@/factories";
import { factoriesHash, overviewHash, boardHashFor, parseRoute, readLastFactory, resolveRoute, switchHash, writeLastFactory, type Resolved } from "@/routes";
import { SettingsView } from "./Settings";
import { confirmUiLoaded, getUiStatus, reloadUi } from "@/uiStatus";
import { OverviewView } from "./Overview";
import { FactoryControls } from "./FactoryControls";
import { BoardView } from "./Board";
import { FactoriesView } from "./Factories";
import type { Overview } from "@/overview";
import { EMPTY, FULL, PARTIAL } from "./overview.fixtures";
import { previewInvoke, previewRows } from "./factories.fixtures";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type FactoryRoute = Exclude<Resolved, { kind: "factories" }>;

const go = (hash: string) => { window.location.hash = hash; };

/** First usable factory from the registry. */
export function pickFactory(rows: FactoryRow[]): FactoryRow | null {
  return rows.find(isUsable) ?? null;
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

/** Breadcrumb "All factories › <factory switcher>", shown above the Overview and Board titles. */
export function FactoryNav({ route, rows }: { route: FactoryRoute; rows: FactoryRow[] }) {
  const cur = rows.find((r) => r.id === route.id);
  const options = rows.map((r) => ({
    id: r.id,
    name: factoryName(r),
    disabledReason: r.missing ? REASON_COPY.missing : !r.valid ? REASON_COPY.invalid : undefined,
  }));
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="m-0 flex min-w-0 list-none items-center gap-1 p-0 text-label">
        <li className="shrink-0">
          <a href={factoriesHash} className="rounded-sm text-ink-2 underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">All factories</a>
        </li>
        <li aria-hidden="true" className="flex shrink-0 items-center text-ink-2"><ChevronRight className="stroke-icon size-4" /></li>
        <li className="min-w-0">
          <FactorySwitcher
            className="max-w-xs"
            current={{ id: route.id, name: cur ? factoryName(cur) : route.id }}
            options={options}
            onSelect={(id) => { writeLastFactory(id); go(switchHash(route, id)); }}
            onAll={() => go(factoriesHash)}
          />
        </li>
      </ol>
    </nav>
  );
}

function LiveFactory({ route, rows, call }: { route: FactoryRoute; rows: FactoryRow[]; call?: Invoke }) {
  const q = useOverview(route.id, call);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    writeLastFactory(route.id);
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, [route.id]);
  const row = rows.find((r) => r.id === route.id);
  const nav = <FactoryNav route={route} rows={rows} />;
  const staleMinutes = q.dataUpdatedAt ? Math.max(0, Math.floor((now - q.dataUpdatedAt) / 60000)) : 0;
  const refetch = q.refetch;
  const actions = useMemo(() => ({ call: call ?? invoke, factory: route.id, onDone: () => refetch() }), [call, route.id, refetch]);
  if (route.kind === "board")
    return <BoardView nav={nav} actions={actions} stage={route.stage} data={q.data} error={q.error as OverviewError | null} loading={q.isPending} onBack={() => go(overviewHash(route.id))} />;
  return (
    <OverviewView
      nav={nav}
      actions={actions}
      onSelectStage={(s) => go(boardHashFor(route.id, s))}
      factoryName={row ? factoryName(row) : route.id}
      data={q.data}
      error={q.error as OverviewError | null}
      loading={q.isPending}
      stale={q.stale}
      staleMinutes={staleMinutes}
      onRetry={() => void q.refetch()}
      controls={<FactoryControls ctx={actions} />}
    />
  );
}

/** All factories: one overview query per usable row (shared key with the Overview screen, 15 s poll). */
function LiveFactories({ rows, notice, call }: { rows: FactoryRow[]; notice: boolean; call?: Invoke }) {
  const streaks = useRef(new Map<string, FailureStreak>());
  const streak = (id: string) => {
    let s = streaks.current.get(id);
    if (!s) streaks.current.set(id, (s = new FailureStreak()));
    return s;
  };
  const usable = rows.filter(isUsable);
  const qs = useQueries({ queries: usable.map((r) => listOverviewOptions(r.id, streak(r.id), call)) });
  const byId = new Map(usable.map((r, i) => [r.id, qs[i]]));
  const models = rows.map((r) => {
    const q = byId.get(r.id);
    return toRowModel(r, { data: q?.data, error: (q?.error as OverviewError | null) ?? null, failures: streak(r.id).count });
  });
  return <FactoriesView rows={models} notice={notice} onOpen={(id) => { writeLastFactory(id); go(overviewHash(id)); }} />;
}

function LiveSettings({ tauri }: { tauri: boolean }) {
  const q = useQuery({ queryKey: ["ui-status"], queryFn: () => getUiStatus(), enabled: tauri, retry: 0, networkMode: "always" });
  const [reloading, setReloading] = useState(false);
  return <SettingsView browser={!tauri} status={q.data} error={!!q.error} loading={q.isLoading} reloading={reloading} onReload={() => { setReloading(true); reloadUi().catch(() => setReloading(false)); }} />;
}

/** App shell below the gallery: registry → route → All factories / Overview / Board. */
export function OverviewScreen({ hash, previewState }: { hash: string; previewState: string }) {
  const tauri = inTauri();
  const call = useMemo<Invoke | undefined>(() => (tauri ? undefined : previewInvoke(previewState)), [tauri, previewState]);
  const reg = useQuery({ ...factoriesQueryOptions(call), queryKey: ["factories", tauri ? "" : previewState] as const });
  const parsed = parseRoute(hash);
  // Rendering at all proves this UI loaded: an installed bundle is not marked bad on next start.
  useEffect(() => { if (tauri) void confirmUiLoaded().catch(() => undefined); }, [tauri]);
  if (parsed.kind === "gallery") return null;
  if (parsed.kind === "settings") return <LiveSettings tauri={tauri} />;

  // Browser preview of the single-factory fixture states (`#overview?state=stale`, `#board?stage=x&state=y`).
  if (!tauri && (parsed.kind === "overview" || parsed.kind === "board") && parsed.id === null) {
    const rows = previewRows("many");
    const r: FactoryRoute = parsed.kind === "board" ? { kind: "board", id: rows[0].id, stage: parsed.stage } : { kind: "overview", id: rows[0].id };
    const nav = <FactoryNav route={r} rows={rows} />;
    if (parsed.kind === "board") return <BoardView nav={nav} stage={parsed.stage} onBack={() => go("#overview")} data={previewData(previewState)} />;
    return <OverviewView nav={nav} onSelectStage={(s) => go(`#board?stage=${s}`)} factoryName={factoryName(rows[0])} onRetry={() => undefined} onInstallDaemon={() => undefined} {...previewProps(previewState)} />;
  }

  if (!reg.data) return <FactoriesView loading={!reg.error} error={(reg.error as OverviewError | null) ?? null} onRetry={() => void reg.refetch()} />;
  const route = resolveRoute(parsed, reg.data, readLastFactory());
  if (route.kind === "factories") return <LiveFactories rows={reg.data} notice={route.notice} call={call} />;
  return <LiveFactory key={route.id} route={route} rows={reg.data} call={call} />;
}
