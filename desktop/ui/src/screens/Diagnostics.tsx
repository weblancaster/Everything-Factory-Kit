import { useCallback, useEffect, useState } from "react";
import { Badge, type BadgeTone } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { Panel } from "@/components/ds/Panel";
import { Spinner } from "@/components/ds/Spinner";
import { normalizeError, runAction, type Call } from "@/actions";

export type Check = { id: string; status: string; detail?: string; fix?: string };
export type Diagnostics = { status: string; checks: Check[] };
export type DiagState = { phase: "loading" } | { phase: "error"; message: string } | { phase: "done"; data: Diagnostics };

const TONE: Record<string, BadgeTone> = { ok: "ok", warn: "warn", fail: "bad" };
const LABEL: Record<string, string> = { ok: "OK", warn: "Warning", fail: "Failed" };
const tone = (s: string): BadgeTone => TONE[s] ?? "neutral";

export const diagnosticsArgv = (): string[] => ["diagnostics"];

export function parseDiagnostics(v: unknown): Diagnostics {
  const o = (v ?? {}) as { status?: unknown; checks?: unknown };
  if (!Array.isArray(o.checks)) throw new Error("Unexpected diagnostics output.");
  return { status: typeof o.status === "string" ? o.status : "ok", checks: o.checks as Check[] };
}

/** Loads on mount and on `recheck`; the newest request wins. */
export function useDiagnostics(call: Call, factory: string) {
  const [state, setState] = useState<DiagState>({ phase: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ phase: "loading" });
    runAction(call, factory, diagnosticsArgv())
      .then((v) => live && setState({ phase: "done", data: parseDiagnostics(v) }))
      .catch((e) => live && setState({ phase: "error", message: normalizeError(e).message }));
    return () => { live = false; };
  }, [call, factory, n]);
  return { state, recheck: useCallback(() => setN((x) => x + 1), []) };
}

/** Panel body (pure): one state in, markup out. */
export function DiagnosticsPanel({ state, onRecheck }: { state: DiagState; onRecheck?: () => void }) {
  const busy = state.phase === "loading";
  const recheck = <Button size="sm" disabled={busy} onClick={onRecheck}>Recheck</Button>;
  const badge = state.phase === "done" ? <Badge tone={tone(state.data.status)}>{LABEL[state.data.status] ?? state.data.status}</Badge> : undefined;
  return (
    <Panel title="Health checks" badge={badge} actions={recheck}>
      {state.phase === "loading" && <p className="m-0 flex items-center gap-2 text-label text-ink-2"><Spinner size="sm" label="Checking…" />Checking…</p>}
      {state.phase === "error" && <p role="alert" className="m-0 text-label text-bad-ink">Could not run diagnostics: {state.message}</p>}
      {state.phase === "done" && state.data.checks.every((c) => c.status === "ok") && (
        <p className="m-0 text-label text-ink-2">All {state.data.checks.length} checks ok</p>
      )}
      {state.phase === "done" && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {state.data.checks.map((c) => (
            <li key={c.id} data-check={c.id} className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate text-label font-medium text-ink">{c.id}</span>
                <Badge tone={tone(c.status)}>{LABEL[c.status] ?? c.status}</Badge>
              </div>
              {c.detail && <p className="m-0 text-label text-ink-2">{c.detail}</p>}
              {c.status !== "ok" && c.fix && <code className="font-mono text-caption text-ink">{c.fix}</code>}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function LiveDiagnostics({ call, factory }: { call: Call; factory: string }) {
  const { state, recheck } = useDiagnostics(call, factory);
  return <DiagnosticsPanel state={state} onRecheck={recheck} />;
}
