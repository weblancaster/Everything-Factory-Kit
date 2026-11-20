import { useEffect, useState } from "react";
import { inTauri } from "@/runtime";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ds/Button";
import { normalizeError, type ActionError } from "@/actions";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Copy for an efk older than this app. No shell commands: the button installs the efk the app ships. */
export const EFK_UPDATE_COPY = {
  button: "Update efk",
  config: "This app ships a newer efk. Update efk to edit settings here. Values below are the effective config.",
  notInstalled: "The efk CLI isn't installed. Update efk to install the copy this app ships, then retry.",
  syncFailed: "Couldn't update the installed efk to the one this app ships. Some features may not work until you update efk.",
  outdated: "The installed efk is older than this app. Update efk, then try again.",
} as const;

/** Runs the app's `install_self` command (copies the shipped efk to ~/.efk/bin), then `onDone`. */
export async function updateEfk(call: Invoke = invoke, onDone?: () => unknown): Promise<ActionError | null> {
  try {
    await call("install_self");
  } catch (e) {
    return normalizeError(e);
  }
  await onDone?.();
  return null;
}

/** "Update efk" button: installs the shipped efk, then refreshes the caller. */
export function UpdateEfkButton({ call, onDone, size = "sm" }: { call?: Invoke; onDone?: () => unknown; size?: "sm" | "md" }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ActionError | null>(null);
  const run = async () => {
    setBusy(true);
    setError(await updateEfk(call ?? invoke, onDone));
    setBusy(false);
  };
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button size={size} loading={busy} disabled={busy} onClick={() => void run()}>{EFK_UPDATE_COPY.button}</Button>
      {error && <span role="alert" className="text-caption text-bad-ink">{`Couldn't update efk. ${error.code}: ${error.message}`}</span>}
    </span>
  );
}

export type EfkSync =
  | { state: "pending" | "no_sidecar" | "in_sync" }
  | { state: "synced"; restarted: string[]; deferred: string[]; warnings: string[] }
  | { state: "failed"; code: string; message: string };

/** Reads the startup sync outcome (Tauri only). */
export const loadEfkSync = (call: Invoke = invoke) => call("efk_sync_status") as Promise<EfkSync>;

/** Non-blocking notice when the startup sync failed; dismissible, offers Update efk. Renders nothing otherwise. */
export function EfkSyncNoticeView({ sync, call, onDismiss, onDone }: { sync: EfkSync | null; call?: Invoke; onDismiss?: () => void; onDone?: () => unknown }) {
  if (!sync || sync.state !== "failed") return null;
  return (
    <div role="status" data-efk-sync="failed" className="fixed right-4 bottom-4 z-50 flex max-w-md flex-col gap-2 rounded-lg bg-warn-fill p-4 text-label text-warn-ink shadow-1">
      <span className="font-semibold">efk is out of date</span>
      <span>{EFK_UPDATE_COPY.syncFailed}</span>
      <span className="text-caption">{`${sync.code}: ${sync.message}`}</span>
      <div className="flex gap-2">
        <UpdateEfkButton call={call} onDone={onDone} />
        <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>
      </div>
    </div>
  );
}

/** Live notice: reads `efk_sync_status` once (Tauri only). */
export function EfkSyncNotice({ call }: { call?: Invoke }) {
  const [sync, setSync] = useState<EfkSync | null>(null);
  useEffect(() => {
    if (!inTauri()) return;
    loadEfkSync(call ?? invoke).then(setSync, () => setSync(null));
  }, [call]);
  return <EfkSyncNoticeView sync={sync} call={call} onDismiss={() => setSync(null)} onDone={() => window.location.reload()} />;
}
