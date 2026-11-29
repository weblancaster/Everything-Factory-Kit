import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ds/Button";
import { CopyButton } from "@/components/ds/CopyButton";
import { Spinner } from "@/components/ds/Spinner";
import { SlideOver } from "@/components/shell/SlideOver";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { normalizeError, runAction, type ActionError, type Call } from "@/actions";
import { MARKET_ARGV, PACK_MAX_BYTES, packBody, packBytes, validPackId, type Pack } from "@/market";
import { PackContent } from "./PackContent";
import { SetupErrorLine } from "./setup/SetupWizard";

export const SHARE_COPY = {
  title: "Share as pack",
  preparing: "Preparing your pack…",
  idError: "Use 2–48 lowercase letters, digits or dashes, starting with a letter or digit.",
  nameError: "Give the pack a name (up to 80 characters).",
  summaryError: "Describe it in one line (up to 280 characters).",
  sizeError: "This pack is over 64 KB; remove a workflow or shorten the text.",
  edit: "To change these lines, cancel and update this factory's interview answers, or run `efk pack export > pack.json` in a terminal, edit the file, and publish it with `efk pack publish pack.json`.",
  checkbox: "I've read every line above. It contains nothing private (names, emails, links to private systems).",
  publishing: "Opening a pull request with your GitHub login…",
  submitted: "Submitted for review.",
  after: "Your pack appears in the Marketplace after the registry owner reviews and merges it. You can follow the pull request on GitHub.",
} as const;

export type ShareEdits = { id: string; name: string; summary: string };
export type Published = { pr_url: string; id: string; author: string; branch: string };
export type SharePhase =
  | { kind: "loading" }
  | { kind: "export-error"; error: ActionError }
  | { kind: "form"; error?: ActionError | null }
  | { kind: "publishing" }
  | { kind: "published"; result: Published };

const chars = (s: string) => [...s].length;
const oneLine = (s: string) => !/[\r\n]/.test(s);

/** The first problem with each of the three editable fields, in the limits of `efk pack` (internal/market): null when fine. */
export function fieldErrors(e: ShareEdits): { id: string | null; name: string | null; summary: string | null } {
  const name = e.name.trim();
  const summary = e.summary.trim();
  return {
    id: validPackId(e.id.trim()) ? null : SHARE_COPY.idError,
    name: name && chars(name) <= 80 && oneLine(name) ? null : SHARE_COPY.nameError,
    summary: summary && chars(summary) <= 280 && oneLine(summary) ? null : SHARE_COPY.summaryError,
  };
}

/** Publish is allowed when every field is valid, the human has read the preview, and the body fits 64 KB. */
export function canPublish(edits: ShareEdits, checked: boolean, bytes: number): boolean {
  const e = fieldErrors(edits);
  return checked && !e.id && !e.name && !e.summary && bytes <= PACK_MAX_BYTES;
}

function Field({ id, label, error, children }: { id: string; label: string; error: string | null; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error && <p id={`${id}-err`} className="m-0 text-caption text-bad-ink">{error}</p>}
    </div>
  );
}

export type SharePackViewProps = {
  phase: SharePhase;
  draft?: Pack;
  edits: ShareEdits;
  checked: boolean;
  /** Fields whose error is shown: after the human typed in them. */
  touched?: Partial<Record<keyof ShareEdits, boolean>>;
  onEdit?: (k: keyof ShareEdits, v: string) => void;
  onChecked?: (v: boolean) => void;
  onPublish?: () => void;
  onClose?: () => void;
};

/** Pure sheet: every state is a function of these props. */
export function SharePackView({ phase, draft, edits, checked, touched = {}, onEdit, onChecked, onPublish, onClose }: SharePackViewProps) {
  const close = () => onClose?.();
  if (phase.kind === "loading") {
    return (
      <SlideOver labelId="share-pack-title" title={SHARE_COPY.title} onClose={close}>
        <div role="status" className="flex items-center gap-2 text-label text-ink-2"><Spinner decorative />{SHARE_COPY.preparing}</div>
      </SlideOver>
    );
  }
  if (phase.kind === "export-error") {
    return (
      <SlideOver labelId="share-pack-title" title={SHARE_COPY.title} onClose={close} footer={<div className="flex justify-end"><Button onClick={close}>Close</Button></div>}>
        <SetupErrorLine error={phase.error} />
      </SlideOver>
    );
  }
  if (phase.kind === "published") {
    return (
      <SlideOver labelId="share-pack-title" title={SHARE_COPY.title} onClose={close} footer={<div className="flex justify-end"><Button variant="primary" onClick={close}>Done</Button></div>}>
        <div role="status" className="rounded-lg bg-ok-fill p-3 text-body font-semibold text-ok-ink">{SHARE_COPY.submitted}</div>
        <div className="flex min-w-0 items-center gap-2">
          <code data-pr-url className="min-w-0 flex-1 break-all font-mono text-label text-ink">{phase.result.pr_url}</code>
          <CopyButton text={phase.result.pr_url} what="link" />
        </div>
        <p className="m-0 text-label text-ink-2">{SHARE_COPY.after}</p>
      </SlideOver>
    );
  }
  const publishing = phase.kind === "publishing";
  const errs = fieldErrors(edits);
  const bytes = draft ? packBytes(packBody(draft, edits)) : 0;
  const tooBig = bytes > PACK_MAX_BYTES;
  const err = (k: keyof ShareEdits) => (touched[k] ? errs[k] : null);
  const ok = !!draft && canPublish(edits, checked, bytes);
  return (
    <SlideOver labelId="share-pack-title" title={SHARE_COPY.title} onClose={close}
      footer={(
        <div className="flex flex-col gap-2">
          {publishing && <div role="status" className="flex items-center gap-2 text-label text-ink-2"><Spinner decorative size="sm" />{SHARE_COPY.publishing}</div>}
          <div className="flex justify-end gap-2">
            <Button disabled={publishing} onClick={close}>Cancel</Button>
            <Button variant="primary" loading={publishing} disabled={!ok} onClick={onPublish}>Publish</Button>
          </div>
        </div>
      )}>
      <Field id="share-id" label="Pack id" error={err("id")}>
        <Input id="share-id" data-default-focus value={edits.id} disabled={publishing} aria-invalid={err("id") ? true : undefined} aria-describedby={err("id") ? "share-id-err" : undefined} onChange={(e) => onEdit?.("id", e.target.value)} />
      </Field>
      <Field id="share-name" label="Name" error={err("name")}>
        <Input id="share-name" value={edits.name} disabled={publishing} aria-invalid={err("name") ? true : undefined} aria-describedby={err("name") ? "share-name-err" : undefined} onChange={(e) => onEdit?.("name", e.target.value)} />
      </Field>
      <Field id="share-summary" label="Summary" error={err("summary")}>
        <Textarea id="share-summary" rows={3} value={edits.summary} disabled={publishing} aria-invalid={err("summary") ? true : undefined} aria-describedby={err("summary") ? "share-summary-err" : undefined} onChange={(e) => onEdit?.("summary", e.target.value)} />
      </Field>
      {draft && (
        <div data-share-preview className="flex flex-col gap-3 rounded-xl bg-panel p-3">
          <PackContent pack={draft} />
        </div>
      )}
      <p className="m-0 text-label text-ink-2">{SHARE_COPY.edit}</p>
      <div className="flex items-start gap-2">
        <Checkbox id="share-read" checked={checked} disabled={publishing} onCheckedChange={(v) => onChecked?.(v === true)} className="mt-0.5" />
        <Label htmlFor="share-read" className="items-start">{SHARE_COPY.checkbox}</Label>
      </div>
      {tooBig && <p role="alert" className="m-0 text-caption text-bad-ink">{SHARE_COPY.sizeError}</p>}
      {phase.kind === "form" && phase.error && <SetupErrorLine error={phase.error} />}
    </SlideOver>
  );
}

/** Share as pack (Settings): `pack export` → edit id, name and summary → review every line → `pack publish --stdin`. */
export function SharePackSheet({ call, factory, onClose }: { call: Call; factory: string; onClose: () => void }) {
  const [phase, setPhase] = useState<SharePhase>({ kind: "loading" });
  const [draft, setDraft] = useState<Pack | undefined>();
  const [edits, setEdits] = useState<ShareEdits>({ id: "", name: "", summary: "" });
  const [touched, setTouched] = useState<Partial<Record<keyof ShareEdits, boolean>>>({});
  const [checked, setChecked] = useState(false);
  // The state lags a render behind: this ref keeps a double click from publishing twice.
  const working = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    runAction(call, factory, MARKET_ARGV.export())
      .then((r) => {
        if (cancelled) return;
        const d = r as Pack;
        setDraft(d);
        setEdits({ id: d.id ?? "", name: d.name ?? "", summary: d.summary ?? "" });
        setTouched({ id: !!d.id && !validPackId(d.id), name: false, summary: false });
        setPhase({ kind: "form" });
      })
      .catch((e) => { if (!cancelled) setPhase({ kind: "export-error", error: normalizeError(e) }); });
    return () => { cancelled = true; mounted.current = false; };
  }, [call, factory]);

  async function publish() {
    if (working.current || !draft || phase.kind === "publishing") return;
    if (!canPublish(edits, checked, packBytes(packBody(draft, edits)))) return;
    working.current = true;
    setPhase({ kind: "publishing" });
    try {
      const r = (await runAction(call, factory, MARKET_ARGV.publish(), packBody(draft, edits))) as Published;
      if (mounted.current) setPhase({ kind: "published", result: r });
    } catch (e) {
      if (mounted.current) setPhase({ kind: "form", error: normalizeError(e) });
    } finally {
      working.current = false;
    }
  }

  return (
    <SharePackView phase={phase} draft={draft} edits={edits} checked={checked} touched={touched}
      onEdit={(k, v) => { setEdits((x) => ({ ...x, [k]: v })); setTouched((t) => ({ ...t, [k]: true })); }}
      onChecked={setChecked} onPublish={() => void publish()} onClose={onClose} />
  );
}
