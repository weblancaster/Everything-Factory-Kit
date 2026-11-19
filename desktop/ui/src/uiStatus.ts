import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./runtime";

export type UiStatus = {
  shell_version: string;
  ui_version: string | null;
  source: "installed" | "bundled";
  last_install_at: string | null;
  skipped_bad: string[];
};

type Invoke = (cmd: string) => Promise<unknown>;

/** Boot handshake: tells the shell this UI rendered. Idempotent and a no-op outside Tauri. */
export async function signalReady(call: Invoke = invoke, tauri: boolean = inTauri()): Promise<void> {
  if (!tauri) return;
  try { await call("ui_ready"); } catch { /* the shell's deadline falls back to the embedded UI */ }
}

export const loadUiStatus = (call: Invoke = invoke) => call("ui_status") as Promise<UiStatus>;

/** "Last UI install" copy: relative to `now`, or "never". */
export function installedAgo(at: string | null, now: Date = new Date()): string {
  if (!at) return "never";
  const s = (now.getTime() - Date.parse(at)) / 1000;
  if (!Number.isFinite(s)) return "never";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** "Reload UI": reloads the webview only for an installed bundle; bundled is a no-op. */
export function reloadUi(status: Pick<UiStatus, "source">, reload: () => void = () => window.location.reload()): boolean {
  if (status.source !== "installed") return false;
  reload();
  return true;
}
