import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import { installedAgo, loadUiStatus, reloadUi, type UiStatus } from "@/uiStatus";
import { Modal } from "./NeedsYouActions";

export type AboutState = { status: "loading" } | { status: "error" } | { status: "ready"; data: UiStatus };

/** Rows and states of "About this app"; pure so it renders statically in tests. */
export function AboutView({ state, now, onRetry, onReload, onClose }: { state: AboutState; now?: Date; onRetry: () => void; onReload: () => void; onClose: () => void }) {
  return (
    <Modal title="About this app" onClose={onClose}>
      {state.status === "loading" && <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading</p>}
      {state.status === "error" && (
        <div className="flex flex-col gap-2">
          <p role="alert" className="m-0 text-body text-ink">Could not read UI status</p>
          <div><Button size="sm" onClick={onRetry}>Retry</Button></div>
        </div>
      )}
      {state.status === "ready" && (
        <>
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-body">
            <dt className="text-ink-2">App shell</dt>
            <dd className="m-0 min-w-0 break-words text-ink">{state.data.shell_version}</dd>
            <dt className="text-ink-2">UI</dt>
            <dd className="m-0 min-w-0 break-words text-ink">{state.data.ui_version ?? "embedded"} ({state.data.source})</dd>
            <dt className="text-ink-2">Last UI install</dt>
            <dd className="m-0 text-ink">{installedAgo(state.data.last_install_at, now)}</dd>
          </dl>
          {state.data.skipped_bad.map((v) => (
            <p key={v} role="status" className="m-0 break-words text-body text-warn">Skipped bad UI {v}</p>
          ))}
          <div className="flex items-center justify-end gap-2">
            {state.data.source === "bundled" && <span className="text-label text-ink-2">Using bundled UI</span>}
            <Button size="sm" disabled={state.data.source === "bundled"} onClick={onReload}>Reload UI</Button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** Sidebar "About this app" handler: the dialog reads Tauri UI status, so the row exists only in Tauri. */
export const aboutHandler = (tauri: boolean, open: () => void): (() => void) | undefined => (tauri ? open : undefined);

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const q = useQuery({ queryKey: ["ui_status"], queryFn: () => loadUiStatus(), retry: false, gcTime: 0 });
  const [pending, setPending] = useState(false);
  const state: AboutState = q.isError ? { status: "error" } : q.data && !pending ? { status: "ready", data: q.data } : { status: "loading" };
  return <AboutView state={state} onRetry={() => { setPending(true); void q.refetch().finally(() => setPending(false)); }} onReload={() => { if (q.data) reloadUi(q.data); }} onClose={onClose} />;
}
