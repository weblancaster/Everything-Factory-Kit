import { invoke } from "@tauri-apps/api/core";
import type { QueryClient } from "@tanstack/react-query";

export type ConnectionError = { code: string; message: string; remediation?: string };

export type Connection =
  | { mode: "local" }
  | { mode: "remote"; hostname: string; address: string; version: string; build: string; reachable?: boolean; error?: ConnectionError };

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const HEX64 = "[0-9a-f]{64}";
/** Either query order, like Rust parse_conn. */
export const CONNECTION_RE = new RegExp(`^efk://[^\\s/?#@]+:\\d{1,5}\\?(?:fp=${HEX64}&token=${HEX64}|token=${HEX64}&fp=${HEX64})$`);
export const INVALID_PASTE = "Paste the whole line efk serve pair printed.";

/** Client-side shape check only; Rust parse_conn is the authority. */
export function validateConnection(s: string): string | null {
  const v = s.trim();
  if (v === "") return null;
  return CONNECTION_RE.test(v) ? null : INVALID_PASTE;
}

export const connectionLabel = (c: Connection | undefined): string => (c?.mode === "remote" ? c.hostname : "This computer");

/** Why New factory is unavailable while connected to `host`: setup runs only on the computer that hosts the factory. */
export const newFactoryRemoteNote = (host: string): string =>
  `New factories are set up on the computer that runs them. Disconnect to set one up on this computer, or open EFK on ${host} to set one up there.`;

export const loadConnection = (call: Invoke = invoke) => call("remote_status") as Promise<Connection>;
export const connectRemote = (connection: string, call: Invoke = invoke) => call("remote_connect", { connection: connection.trim() }) as Promise<Connection>;
export const disconnectRemote = (call: Invoke = invoke) => call("remote_disconnect") as Promise<Connection>;

/**
 * After connect/disconnect every cached query belongs to the other computer. Cancel in-flight
 * requests (so a late answer from the old computer is dropped), reset every query (mounted
 * observers refetch from the new target; `clear()` would leave them stuck), then go to All factories.
 */
export async function afterConnectionChange(qc: Pick<QueryClient, "cancelQueries" | "resetQueries">, loc: { hash: string }): Promise<void> {
  await qc.cancelQueries();
  await qc.resetQueries();
  loc.hash = "#factories";
}
