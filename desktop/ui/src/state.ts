export const DEFAULT_INTERVAL_SEC = 30;
export const WAIT_TIMEOUT_MS = 30 * 60 * 1000;

export type FactoryRow = {
  id: string;
  name: string;
  root: string;
  watch_port: number;
  running: boolean;
  missing: boolean;
  valid: boolean;
};

export type DaemonStatus = {
  running: boolean;
  last_tick_at: string;
  interval_sec?: number;
};

export type Flow =
  | "waiting"
  | "timeout"
  | "factory-found"
  | "start-daemon"
  | "dashboard"
  | "port-conflict";

export type MachineState = {
  startedAtMs: number;
  knownFactoryIds: Set<string>;
  selectedFactoryId: string | null;
  flow: Flow;
  daemonDownBanner: boolean;
};

export function initialState(nowMs: number): MachineState {
  return {
    startedAtMs: nowMs,
    knownFactoryIds: new Set(),
    selectedFactoryId: null,
    flow: "waiting",
    daemonDownBanner: false,
  };
}

export function isDaemonStale(nowMs: number, daemon: DaemonStatus): boolean {
  const interval = daemon.interval_sec ?? DEFAULT_INTERVAL_SEC;
  const lastTickMs = Date.parse(daemon.last_tick_at);
  if (Number.isNaN(lastTickMs)) return true;
  return nowMs - lastTickMs > (3 * interval * 1000);
}

export function transition(
  state: MachineState,
  nowMs: number,
  factories: FactoryRow[],
  daemon: DaemonStatus | null,
  identityRoot: string | null,
): MachineState {
  if (identityRoot !== null && state.selectedFactoryId !== null) {
    const selected = factories.find((x) => x.id === state.selectedFactoryId);
    if (selected && identityRoot !== selected.root) {
      return { ...state, flow: "port-conflict", daemonDownBanner: false };
    }
  }

  const nextKnown = new Set(state.knownFactoryIds);
  const first = factories.find((x) => x.valid && !x.missing) ?? null;

  if (!first) {
    const timedOut = nowMs - state.startedAtMs >= WAIT_TIMEOUT_MS;
    return {
      ...state,
      knownFactoryIds: nextKnown,
      flow: timedOut ? "timeout" : "waiting",
      daemonDownBanner: false,
    };
  }

  if (!nextKnown.has(first.id)) {
    nextKnown.add(first.id);
    return {
      ...state,
      knownFactoryIds: nextKnown,
      selectedFactoryId: first.id,
      flow: "factory-found",
      daemonDownBanner: false,
    };
  }

  if (!daemon || !daemon.running) {
    return {
      ...state,
      knownFactoryIds: nextKnown,
      selectedFactoryId: first.id,
      flow: "start-daemon",
      daemonDownBanner: false,
    };
  }

  return {
    ...state,
    knownFactoryIds: nextKnown,
    selectedFactoryId: first.id,
    flow: "dashboard",
    daemonDownBanner: isDaemonStale(nowMs, daemon),
  };
}
