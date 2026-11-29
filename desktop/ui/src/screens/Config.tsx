import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Lock } from "lucide-react";
import { Badge } from "@/components/ds/Badge";
import { Button } from "@/components/ds/Button";
import { EFK_UPDATE_COPY, UpdateEfkButton } from "@/efkUpdate";
import { Panel } from "@/components/ds/Panel";
import { SlideOver } from "@/components/shell/SlideOver";
import { ShellActionsContext } from "@/components/shell/AppShell";
import { normalizeError, runAction, type ActionError, type ConfigChange } from "@/actions";
import {
  CONFIG_ERROR_TITLE, changedEdits, classLabel, currentValue, fieldError, fieldKind, fmtValue, groupKeys, loadConfig, resultError, sectionTitle, setArgv, setYamlArgv,
  type ConfigLoad, type DiffRow, type SchemaKey, type SetResult, type SourceRow,
} from "@/config";
import { inboxHash } from "@/routes";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { ActionsCtx } from "./NeedsYouActions";
import { ApprovalDialog } from "./NeedsYouActions";
import { SharePackSheet } from "./SharePackSheet";

export type ConfigPhase =
  | { kind: "editing" }
  | { kind: "reviewing" }
  | { kind: "review"; diff: DiffRow[] }
  | { kind: "saving"; diff: DiffRow[] }
  | { kind: "saved"; diff: DiffRow[] }
  | { kind: "error"; error: ActionError };

export type ConfigViewProps = {
  factoryId: string;
  load: ConfigLoad | { status: "loading" };
  edits: Record<string, string>;
  phase: ConfigPhase;
  /** Full file-vs-baseline diff (`config diff`) while safety changes wait for approval. */
  pendingDiff: ConfigChange[];
  /** Keys in `pendingDiff` that were already pending before this session's save. */
  preexisting?: string[];
  tab: "form" | "raw";
  raw?: string;
  onEdit?: (key: string, v: string) => void;
  onTab?: (t: "form" | "raw") => void;
  onRaw?: (v: string) => void;
  onReview?: () => void;
  onSave?: () => void;
  onCloseReview?: () => void;
  onDiscard?: () => void;
  onReload?: () => void;
  /** Tauri invoke for the Update efk button (defaults to the real one). */
  call?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  onApprove?: () => void;
  /** Opens the Share as pack sheet; the panel is omitted when absent (remote mode). */
  onShare?: () => void;
};

function ErrorBanner({ error, onReload }: { error: ActionError; onReload?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg bg-bad-fill p-4 text-bad-ink">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0 text-label font-semibold">{CONFIG_ERROR_TITLE[error.code] ?? error.code}</p>
        <p className="m-0 text-label">{error.message}</p>
        {error.remediation && <p className="m-0 text-caption">{error.remediation}</p>}
      </div>
      {error.code === "CONFIG_CONFLICT" && onReload && <Button size="sm" onClick={onReload}>Reload</Button>}
    </div>
  );
}

function Field({ k, value, source, readOnly, onEdit }: { k: SchemaKey; value: string; source: string; readOnly: boolean; onEdit?: (v: string) => void }) {
  const id = `cfg-${k.key.replace(/[^a-z0-9]+/gi, "-")}`;
  const err = readOnly ? null : fieldError(k, value);
  const kind = fieldKind(k);
  const disabled = readOnly || !k.editable;
  const control =
    kind === "toggle" ? (
      <NativeSelect id={id} value={value} disabled={disabled} onChange={(e) => onEdit?.(e.target.value)}><option value="true">On</option><option value="false">Off</option></NativeSelect>
    ) : kind === "select" ? (
      <NativeSelect id={id} value={value} disabled={disabled} onChange={(e) => onEdit?.(e.target.value)}>{k.enum!.map((o) => <option key={o} value={o}>{o}</option>)}</NativeSelect>
    ) : (
      <Input id={id} className={cn(kind === "list" || kind === "text" ? "font-mono" : "")} inputMode={kind === "number" ? "numeric" : undefined} value={value} disabled={disabled}
        aria-invalid={err ? true : undefined} aria-describedby={err ? `${id}-err` : undefined} placeholder={kind === "list" ? "a, b, c" : undefined} onChange={(e) => onEdit?.(e.target.value)} />
    );
  return (
    <li className="grid grid-cols-1 items-start gap-3 border-b border-line py-3 last:border-b-0 lg:grid-cols-12">
      <div className="flex min-w-0 flex-col gap-0.5 lg:col-span-5">
        <Label htmlFor={id} className="m-0 truncate font-mono text-label text-ink" title={k.key}>{k.key}</Label>
        {k.description && <p className="m-0 text-caption text-ink-2">{k.description}</p>}
      </div>
      <div className="flex min-w-0 flex-col gap-1 lg:col-span-4">
        {control}
        {err && <p id={`${id}-err`} className="m-0 text-caption text-bad-ink">{err}</p>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 lg:col-span-3">
        <span className="text-caption text-ink-2">from {source}</span>
        {k.approval ? <Badge tone="human"><Lock aria-hidden="true" className="size-3" />Owner decision</Badge> : <Badge tone={k.class === "safety" ? "warn" : "accent"}>{classLabel(k)}</Badge>}
      </div>
    </li>
  );
}

function DiffList({ rows }: { rows: { key: string; from: unknown; to: unknown; class?: string; note?: string }[] }) {
  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {rows.map((r) => (
        <li key={r.key} className="flex flex-wrap items-center gap-3 border-b border-line py-3 last:border-b-0">
          <span className="min-w-0 flex-1 truncate font-mono text-label" title={r.key}>{r.key}</span>
          <span className="font-mono text-label text-ink-2">{fmtValue(r.from)} → {fmtValue(r.to)}</span>
          {r.note && <Badge>{r.note}</Badge>}
          {r.class && <Badge tone={r.class === "safety" ? "warn" : "accent"}>{r.class === "safety" ? "Safety · needs apply" : "Operational · next run"}</Badge>}
        </li>
      ))}
    </ul>
  );
}

function ApplyPending({ diff, preexisting, factoryId, onApprove }: { diff: ConfigChange[]; preexisting: string[]; factoryId: string; onApprove?: () => void }) {
  return (
    <Panel title="Apply pending" subtitle="Saved to the file. Safety changes stay inactive until you approve them." badge={<Badge tone="human" dot>Needs you</Badge>}
      actions={<Button variant="primary" onClick={onApprove}>Approve and apply</Button>}>
      <DiffList rows={diff.map((c) => ({ key: c.path, from: c.from, to: c.to, class: "safety", note: preexisting.includes(c.path) ? "Pending before this save" : undefined }))} />
      <p className="m-0 text-caption text-ink-2">Apply approves every change between the file and the applied baseline, including earlier ones. Also listed in <a className="underline" href={inboxHash(factoryId)}>Inbox</a>. Undo with git or by editing the file back.</p>
    </Panel>
  );
}

/** Settings › Config (full width). Review opens the shared SlideOver with the dry-run diff. */
export function ConfigView(p: ConfigViewProps) {
  const header = (
    <header className="flex flex-col gap-1">
      <h1 className="m-0 text-title font-semibold tracking-tight">Config</h1>
      <p className="m-0 font-mono text-label text-ink-2">.factory/efk.yaml</p>
    </header>
  );
  if (p.load.status === "loading") {
    return <>{header}<div aria-busy="true" className="flex flex-col gap-3">{[0, 1, 2].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-panel" />)}</div></>;
  }
  if (p.load.status === "error") return <>{header}<ErrorBanner error={p.load.error} onReload={p.onReload} /></>;
  const legacy = p.load.status === "legacy";
  const sources: SourceRow[] = p.load.sources;
  const schema = p.load.status === "ready" ? p.load.schema : null;
  if (legacy || !schema) {
    return (
      <>
        {header}
        <div role="status" className="flex flex-col gap-1 rounded-lg bg-warn-fill p-4 text-warn-ink">
          <p className="m-0 text-label font-semibold">Read-only: this efk can&apos;t edit config</p>
          <p className="m-0 text-label">{EFK_UPDATE_COPY.config}</p>
          <div><UpdateEfkButton call={p.call} onDone={p.onReload} /></div>
        </div>
        <Panel title="Effective config">
          <ul className="m-0 flex list-none flex-col p-0">
            {sources.map((r) => (
              <li key={r.key} className="flex flex-wrap items-center gap-3 border-b border-line py-2 last:border-b-0">
                <span className="min-w-0 flex-1 truncate font-mono text-label">{r.key}</span>
                <span className="font-mono text-label">{r.value}</span>
                <span className="text-caption text-ink-2">from {r.source}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </>
    );
  }
  const edits = changedEdits(schema.keys, sources, p.edits);
  const dirty = Object.keys(edits).length;
  const invalid = schema.keys.some((k) => edits[k.key] !== undefined && fieldError(k, edits[k.key]) !== null);
  const busy = p.phase.kind === "reviewing" || p.phase.kind === "saving";
  const editable = schema.keys.filter((k) => k.editable);
  return (
    <>
      {header}
      <Tabs value={p.tab} onValueChange={(t) => p.onTab?.(t as "form" | "raw")}>
        <TabsList aria-label="Editor">
          <TabsTrigger value="form">Form</TabsTrigger>
          <TabsTrigger value="raw">Raw YAML</TabsTrigger>
        </TabsList>
      </Tabs>
      {p.pendingDiff.length > 0 && <ApplyPending diff={p.pendingDiff} preexisting={p.preexisting ?? []} factoryId={p.factoryId} onApprove={p.onApprove} />}
      {p.phase.kind === "error" && <ErrorBanner error={p.phase.error} onReload={p.onReload} />}
      {p.phase.kind === "saved" && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-label">
          <Badge tone="ok" dot>Saved</Badge>
          {p.phase.diff.map((d) => `${d.key} → ${fmtValue(d.to)}`).join(", ")}
          {p.phase.diff.some((d) => d.class === "operational") ? " takes effect at the next run." : ""}
        </div>
      )}
      {p.tab === "raw" ? (
        <Panel title="Raw YAML" subtitle="Validated with a dry run before it is written. Comments are kept as you type them.">
          <Label htmlFor="cfg-raw" className="sr-only">efk.yaml</Label>
          <Textarea id="cfg-raw" rows={24} className="font-mono" value={p.raw ?? ""} disabled={busy} onChange={(e) => p.onRaw?.(e.target.value)} />
        </Panel>
      ) : (
        groupKeys(editable).map((g) => {
          const safety = g.keys.some((k) => k.class === "safety");
          const op = g.keys.some((k) => k.class !== "safety");
          return (
            <Panel key={g.section} title={sectionTitle(g.section)} subtitle={safety && op ? "Mixed: operational changes take effect next run; safety changes need apply" : safety ? "Safety · saved changes need apply" : "Operational · saved changes take effect at the next run"}>
              <ul className="m-0 flex list-none flex-col p-0">
                {g.keys.map((k) => {
                  const cur = currentValue(k, sources);
                  return <Field key={k.key} k={k} value={p.edits[k.key] ?? cur.value} source={edits[k.key] !== undefined ? "edited" : cur.source} readOnly={busy} onEdit={(v) => p.onEdit?.(k.key, v)} />;
                })}
              </ul>
            </Panel>
          );
        })
      )}
      {p.onShare && (
        <Panel title="Share as pack" subtitle="Publish this factory's goals and workflows to the Marketplace. Commands, repos, models and your examples stay private."
          actions={<Button variant="secondary" onClick={p.onShare}>Share as pack…</Button>} />
      )}
      <div className="sticky -bottom-6 z-10 -mx-6 -mb-6 flex items-center justify-end gap-2 border-t border-line bg-canvas px-6 py-3">
        <span className="mr-auto text-caption text-ink-2">{p.tab === "raw" ? "Raw edits replace the whole file." : dirty ? `${dirty} unsaved change${dirty === 1 ? "" : "s"}` : "No changes"}</span>
        <Button variant="destructive-outline" disabled={busy || (p.tab === "form" && dirty === 0)} onClick={p.onDiscard}>Discard</Button>
        <Button variant="primary" loading={p.phase.kind === "reviewing"} disabled={(p.tab === "form" && (dirty === 0 || invalid)) || busy} onClick={p.onReview}>Review changes</Button>
      </div>
      {(p.phase.kind === "review" || p.phase.kind === "saving") && (
        <SlideOver title="Review changes" subtitle={<p className="m-0 text-label text-ink-2">Dry run against .factory/efk.yaml. Nothing is written until you save.</p>} onClose={() => p.onCloseReview?.()}
          footer={<div className="flex justify-end gap-2"><Button onClick={p.onCloseReview} disabled={p.phase.kind === "saving"}>Back</Button><Button variant="primary" loading={p.phase.kind === "saving"} disabled={p.phase.diff.length === 0} onClick={p.onSave}>Save to file</Button></div>}>
          {p.phase.diff.length === 0 ? <p className="m-0 text-label text-ink-2">No effective changes.</p> : <DiffList rows={p.phase.diff} />}
          {p.phase.diff.some((d) => d.class === "safety") && <p className="m-0 text-caption text-ink-2">Safety changes are written to the file but stay inactive until you approve them with Apply.</p>}
        </SlideOver>
      )}
    </>
  );
}

/** Live screen: loads schema + sources, dry-runs on Review, saves with the load-time sha. */
export function LiveConfig({ ctx }: { ctx: ActionsCtx }) {
  const [load, setLoad] = useState<ConfigLoad | { status: "loading" }>({ status: "loading" });
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<ConfigPhase>({ kind: "editing" });
  const [tab, setTab] = useState<"form" | "raw">("form");
  const [raw, setRaw] = useState("");
  const [pendingDiff, setPendingDiff] = useState<ConfigChange[]>([]);
  const [preexisting, setPreexisting] = useState<string[]>([]);
  const [approve, setApprove] = useState(false);
  const [share, setShare] = useState(false);
  // Sharing runs the host's gh as the host's user: it is not offered while connected to another computer.
  const remote = useContext(ShellActionsContext).connectionRemote ?? false;
  const readDiff = useCallback(async () => {
    const rows = await runAction(ctx.call, ctx.factory, ["config", "diff"]).catch(() => []);
    return Array.isArray(rows) ? (rows as ConfigChange[]) : [];
  }, [ctx]);
  const reload = useCallback(async (keepPhase = false) => {
    const l = await loadConfig(ctx.call, ctx.factory);
    setLoad(l);
    setEdits({});
    if (!keepPhase) setPhase({ kind: "editing" });
    const d = l.status === "ready" && l.pending > 0 ? await readDiff() : [];
    setPendingDiff(d);
    return d;
  }, [ctx, readDiff]);
  useEffect(() => { void reload().then((d) => setPreexisting(d.map((c) => c.path))); }, [reload]);
  const sha = load.status === "ready" ? load.schema.file_sha256 : "";
  const pairs = useMemo(() => (load.status === "ready" ? changedEdits(load.schema.keys, load.sources, edits) : {}), [load, edits]);
  const run = async (dry: boolean): Promise<SetResult> => {
    const r = (tab === "raw" ? await runAction(ctx.call, ctx.factory, setYamlArgv(sha, dry), raw) : await runAction(ctx.call, ctx.factory, setArgv(sha, pairs, dry))) as SetResult;
    const e = resultError(r);
    if (e) throw e;
    return r;
  };
  const onReview = async () => {
    setPhase({ kind: "reviewing" });
    try { setPhase({ kind: "review", diff: (await run(true)).diff ?? [] }); } catch (err) { setPhase({ kind: "error", error: normalizeError(err) }); }
  };
  const onSave = async () => {
    if (phase.kind !== "review") return;
    setPhase({ kind: "saving", diff: phase.diff });
    try {
      const r = await run(false);
      await reload(true);
      setPhase({ kind: "saved", diff: r.diff ?? [] });
      await ctx.onDone();
    } catch (err) { setPhase({ kind: "error", error: normalizeError(err) }); }
  };
  const onTab = async (t: "form" | "raw") => {
    setTab(t);
    if (t === "raw" && load.status === "ready") setRaw(load.schema.yaml ?? "");
  };
  return (
    <>
      <ConfigView factoryId={ctx.factory} call={ctx.call} load={load} edits={edits} phase={phase} pendingDiff={pendingDiff} preexisting={preexisting} tab={tab} raw={raw}
        onEdit={(k, v) => setEdits((e) => ({ ...e, [k]: v }))} onTab={(t) => void onTab(t)} onRaw={setRaw} onReview={() => void onReview()} onSave={() => void onSave()}
        onCloseReview={() => setPhase({ kind: "editing" })} onDiscard={() => { setEdits({}); setPhase({ kind: "editing" }); }} onReload={() => void reload()} onApprove={() => setApprove(true)} onShare={remote ? undefined : () => setShare(true)} />
      {share && <SharePackSheet call={ctx.call} factory={ctx.factory} onClose={() => setShare(false)} />}
      {approve && <ApprovalDialog ctx={{ ...ctx, onDone: async () => { await reload(); await ctx.onDone(); } }} item={{ id: "config", kind: "config", title: "apply safety config changes" }} onClose={() => setApprove(false)} />}
    </>
  );
}
