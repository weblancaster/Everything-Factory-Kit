import { invoke } from "@tauri-apps/api/core";

/** `ui_status` payload: which UI the shell is showing (src-tauri/src/lib.rs). */
export type UiStatus = { shell_version: string; ui_version: string; source: "bundled" | "installed" };

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export async function getUiStatus(call: Invoke = invoke): Promise<UiStatus> {
  const raw = (await call("ui_status")) as Partial<UiStatus> | null;
  if (!raw || typeof raw.shell_version !== "string" || typeof raw.ui_version !== "string" || (raw.source !== "bundled" && raw.source !== "installed"))
    throw new Error("Unexpected ui_status payload");
  return raw as UiStatus;
}

/** Tells the shell this UI rendered, so an installed bundle is not marked bad on next start. */
export async function confirmUiLoaded(call: Invoke = invoke): Promise<void> {
  await call("ui_loaded");
}

/** Re-picks the newest compatible bundle and reloads the window. */
export async function reloadUi(call: Invoke = invoke): Promise<void> {
  await call("ui_reload");
}
