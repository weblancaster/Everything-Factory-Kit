import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { afterConnectionChange, connectRemote, disconnectRemote, loadConnection, validateConnection, type Connection, type ConnectionError } from "@/remote";
import { Modal } from "./NeedsYouActions";

type RemoteConnection = Extract<Connection, { mode: "remote" }>;

export type ConnectionState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "local"; value: string; busy: boolean; error?: ConnectionError }
  | { status: "remote"; conn: RemoteConnection; busy: boolean; error?: ConnectionError };

const code = "font-mono text-caption text-ink";

/** Error from the bridge: message, then remediation on its own line. */
function ErrorBlock({ error }: { error: ConnectionError }) {
  return (
    <div role="alert" className="flex flex-col gap-1 text-body text-bad-ink">
      <p className="m-0 break-words">{error.message}</p>
      {error.remediation && <p className="m-0 break-words">{error.remediation}</p>}
    </div>
  );
}

/** States of the sidebar Connection dialog; pure so it renders statically in tests. Never shows the pasted string outside the textarea. */
export function ConnectionView({ state, onChange, onConnect, onDisconnect, onRetry, onClose }: {
  state: ConnectionState;
  onChange: (value: string) => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <Modal title="Connection" onClose={onClose}>
      {state.status === "loading" && <p role="status" className="m-0 flex items-center gap-2 text-body text-ink-2"><Spinner size="sm" decorative />Loading</p>}
      {state.status === "error" && (
        <div className="flex flex-col gap-2">
          <p role="alert" className="m-0 text-body text-ink">Could not read the connection</p>
          <div><Button size="sm" onClick={onRetry}>Retry</Button></div>
        </div>
      )}
      {state.status === "local" && <LocalForm state={state} onChange={onChange} onConnect={onConnect} />}
      {state.status === "remote" && <RemoteInfo state={state} onDisconnect={onDisconnect} onRetry={onRetry} />}
    </Modal>
  );
}

function LocalForm({ state, onChange, onConnect }: { state: Extract<ConnectionState, { status: "local" }>; onChange: (v: string) => void; onConnect: () => void }) {
  const invalid = validateConnection(state.value);
  const disabled = state.busy || invalid !== null || state.value.trim() === "";
  return (
    <>
      <p className="m-0 text-body text-ink-2">This app controls the factories on this computer.</p>
      <div className="flex flex-col gap-1">
        <Label htmlFor="connection-string">Connect to another computer</Label>
        <Textarea
          id="connection-string"
          data-default-focus
          rows={3}
          value={state.value}
          placeholder="efk://host:7643?fp=…&token=…"
          spellCheck={false}
          autoComplete="off"
          readOnly={state.busy}
          aria-invalid={invalid !== null || undefined}
          onChange={(e) => onChange(e.target.value)}
          className="font-mono text-caption"
        />
        {invalid && <p role="alert" className="m-0 text-caption text-bad-ink">{invalid}</p>}
      </div>
      <p className="m-0 text-caption text-ink-2">
        On the EFK computer run <code className={code}>{"efk serve --listen <its VPN or LAN address>:7643"}</code>, then <code className={code}>{"efk serve pair --name <this computer> --address <that address>:7643"}</code>, and paste the line it prints. Use a VPN such as Tailscale to connect from outside your network.
      </p>
      {state.error && <ErrorBlock error={state.error} />}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="primary" disabled={disabled} onClick={onConnect}>{state.busy ? "Connecting…" : "Connect"}</Button>
      </div>
    </>
  );
}

function RemoteInfo({ state, onDisconnect, onRetry }: { state: Extract<ConnectionState, { status: "remote" }>; onDisconnect: () => void; onRetry: () => void }) {
  const c = state.conn;
  const down = c.reachable === false;
  return (
    <>
      <div className="flex flex-col gap-1">
        <p className="m-0 text-body font-semibold text-ink">{down ? `Cannot reach ${c.hostname}` : `Connected to ${c.hostname}`}</p>
        <p className="m-0 text-caption text-ink-2">{`${c.address} · efk ${c.version} (${c.build})`}</p>
      </div>
      {down
        ? c.error && <ErrorBlock error={c.error} />
        : <p className="m-0 text-body text-ink-2">{`Every screen and action now runs on ${c.hostname}. Approvals you give here count as your yes on that computer.`}</p>}
      {state.error && <ErrorBlock error={state.error} />}
      <div className="flex justify-end gap-2">
        {down && <Button size="sm" disabled={state.busy} onClick={onRetry}>Retry</Button>}
        <Button size="sm" variant="secondary" disabled={state.busy} onClick={onDisconnect}>{state.busy ? "Disconnecting…" : "Disconnect"}</Button>
      </div>
    </>
  );
}

const asError = (e: unknown): ConnectionError => {
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { code?: unknown; message?: unknown; remediation?: unknown };
    return { code: String(o.code ?? "COMMAND_FAILED"), message: String(o.message), remediation: typeof o.remediation === "string" ? o.remediation : undefined };
  }
  return { code: "COMMAND_FAILED", message: String(e) };
};

/** Sidebar Connection dialog: paste a connection string, or disconnect from the other computer. */
export function ConnectionDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["remote_status"], queryFn: () => loadConnection(), retry: false });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ConnectionError | undefined>(undefined);
  const run = async (op: () => Promise<Connection>) => {
    setBusy(true);
    setError(undefined);
    try {
      await op();
      await afterConnectionChange(qc, window.location);
      onClose();
    } catch (e) {
      setError(asError(e));
      setBusy(false);
    }
  };
  const state: ConnectionState = q.isError && !pending
    ? { status: "error" }
    : !q.data || pending
      ? { status: "loading" }
      : q.data.mode === "remote"
        ? { status: "remote", conn: q.data, busy, error }
        : { status: "local", value, busy, error };
  return (
    <ConnectionView
      state={state}
      onChange={(v) => { setValue(v); setError(undefined); }}
      onConnect={() => void run(() => connectRemote(value))}
      onDisconnect={() => void run(() => disconnectRemote())}
      onRetry={() => { setPending(true); void q.refetch().finally(() => setPending(false)); }}
      onClose={onClose}
    />
  );
}
