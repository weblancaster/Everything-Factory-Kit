import { isDaemonStale, WAIT_TIMEOUT_MS, type FactoryRow } from "./state";
import { render, type UpdateBanner, type View, withUpdateBanner } from "./screens";
import type { Api, ApiError } from "./api";

export type Clock = {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
};

type Controller = { start(): Promise<void> };

function asApiError(err: unknown): ApiError {
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    return err as ApiError;
  }
  return { code: "COMMAND_FAILED", message: String(err) };
}

function mmss(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export function createController(api: Api, clock: Clock, root: HTMLElement): Controller {
  let startedAt = clock.now();
  let waitPollId: unknown = null;
  let daemonPollId: unknown = null;
  let factoriesPollId: unknown = null;
  let updatePollId: unknown = null;
  let selected: FactoryRow | null = null;
  let promptText = "";
  let lastFactories: FactoryRow[] = [];
  let deferredIds = new Set<string>();
  let update: UpdateBanner = { state: "none" };
  let applyingUpdate = false;
  let updateAvailableBuild: number | null = null;
  let currentViewName: View["name"] = "noop";

  function show(view: View): void {
    currentViewName = view.name;
    root.innerHTML = withUpdateBanner(render(view), update);
  }

  async function refreshUpdateBanner(): Promise<void> {
    if (!api.update_check) return;
    try {
      const out = await api.update_check();
      if (out.available) {
        updateAvailableBuild = out.available.build_num;
        if (!applyingUpdate) update = { state: "available", buildNum: out.available.build_num };
      } else if (!applyingUpdate) {
        update = { state: "none" };
        updateAvailableBuild = null;
      }
    } catch {
      // keep prior banner state
    }
  }

  async function applyUpdate(): Promise<void> {
    if (!api.update_apply || applyingUpdate) return;
    applyingUpdate = true;
    update = { state: "applying", buildNum: updateAvailableBuild ?? 0 };
    // Repaint the current screen with the banner state.
    root.innerHTML = withUpdateBanner(root.innerHTML, update);
    try {
      const out = await api.update_apply();
      deferredIds = new Set(out.deferred);
      if ((globalThis as any).__efk_restart_app && typeof (globalThis as any).__efk_restart_app === "function") {
        await (globalThis as any).__efk_restart_app();
      }
      update = { state: "none" };
      applyingUpdate = false;
    } catch (err) {
      const e = asApiError(err);
      update = { state: "failed", message: e.message, buildNum: updateAvailableBuild };
      applyingUpdate = false;
      root.innerHTML = withUpdateBanner(root.innerHTML, update);
    }
  }

  async function loadFactories(): Promise<FactoryRow[]> {
    const out = await api.factories();
    lastFactories = out.factories;
    return out.factories;
  }

  async function openDashboard(id: string): Promise<void> {
    show({ name: "dashboard-loading" });
    try {
      await api.watch_start(id);
      const row = lastFactories.find((x) => x.id === id);
      show({ name: "dashboard-live", nameText: row?.name ?? id });
      pollDaemon(id);
    } catch (err) {
      const e = asApiError(err);
      if (e.code === "IDENTITY_MISMATCH" || e.code === "PORT_UNREACHABLE") {
        const row = lastFactories.find((x) => x.id === id);
        show({ name: "dashboard-port-conflict", port: row?.watch_port ?? 0 });
      } else {
        show({ name: "dashboard-watch-failed", error: e.message });
      }
    }
  }

  function pollDaemon(id: string): void {
    if (daemonPollId) clock.clearInterval(daemonPollId);
    daemonPollId = clock.setInterval(async () => {
      const status = await api.daemon_status(id);
      if (!status.running || isDaemonStale(clock.now(), status)) {
        show({ name: "dashboard-daemon-down" });
      }
    }, 10_000);
  }

  function renderFactoriesList(rows: FactoryRow[]): void {
    if (rows.length === 0) {
      show({ name: "factories-empty" });
      return;
    }
    show({
      name: "factories-list",
      rows: rows.map((row) => ({
        id: row.id,
        name: row.name,
        root: row.root,
        pill: row.missing ? "Missing" : row.valid ? "Running" : "Invalid",
        openDisabled: row.missing || !row.valid,
        restartPending: deferredIds.has(row.id),
      })),
    });
  }

  root.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const action = target.getAttribute("data-action");
    if (!action) return;

    if (action === "show-factories") {
      renderFactoriesList(lastFactories);
      return;
    }
    if (action === "update-now") {
      await applyUpdate();
      return;
    }
    if (action === "install") {
      show({ name: "install-installing" });
      try {
        const result = await api.install_self();
        if (result.quarantined) {
          show({ name: "install-quarantined", path: result.path });
        } else {
          show({ name: "install-installed", version: result.version, path: result.path });
        }
      } catch (err) {
        show({ name: "install-failed", error: asApiError(err).message });
      }
      return;
    }
    if (action === "retry-install") {
      show({ name: "install-not-installed" });
      return;
    }
    if (action === "continue") {
      show({ name: "connect-pick" });
      return;
    }
    if (action === "pick-hermes" || action === "pick-claude" || action === "pick-generic") {
      const harness = action === "pick-hermes" ? "hermes" : action === "pick-claude" ? "claude-code" : "generic";
      promptText = await api.guide(harness);
      show({ name: "connect-prompt", prompt: promptText });
      return;
    }
    if (action === "copy-prompt" || action === "copy-prompt-again") {
      await navigator.clipboard.writeText(promptText);
      startedAt = clock.now();
      show({ name: "connect-copied" });
      return;
    }
    if (action === "start-daemon" && selected) {
      await api.daemon_install(selected.id);
      const status = await api.daemon_status(selected.id);
      if (status.running) {
        await openDashboard(selected.id);
      }
      return;
    }
    if (action === "use-another-port" && selected) {
      await api.reassign_port(selected.id);
      await openDashboard(selected.id);
      return;
    }
    if (action?.startsWith("open-")) {
      const id = action.slice(5);
      selected = lastFactories.find((x) => x.id === id) ?? null;
      if (!selected) {
        const rows = await loadFactories();
        selected = rows.find((x) => x.id === id) ?? null;
      }
      if (selected) await openDashboard(id);
      return;
    }
  });

  async function start(): Promise<void> {
    await refreshUpdateBanner();

    try {
      const rows = await loadFactories();
      if (rows.length === 0) {
        show({ name: "connect-pick" });
      } else {
        renderFactoriesList(rows);
      }
    } catch (err) {
      const e = asApiError(err);
      if (e.code === "NOT_INSTALLED") {
        show({ name: "install-not-installed" });
      }
    }

    if (waitPollId) clock.clearInterval(waitPollId);
    waitPollId = clock.setInterval(async () => {
      if (currentViewName !== "connect-copied" && currentViewName !== "waiting") return;

      const elapsed = clock.now() - startedAt;
      if (elapsed >= WAIT_TIMEOUT_MS) {
        show({
          name: "waiting-timeout",
          prompt: promptText,
          folderHint: "Open folder",
          doctor: "efk doctor",
        });
        if (waitPollId) {
          clock.clearInterval(waitPollId);
          waitPollId = null;
        }
        return;
      }

      show({ name: "waiting", elapsed: mmss(elapsed) });
      const rows = await loadFactories();
      const first = rows.find((x) => x.valid && !x.missing);
      if (!first) return;

      if (waitPollId) {
        clock.clearInterval(waitPollId);
        waitPollId = null;
      }
      selected = first;
      const status = await api.daemon_status(first.id);
      if (!status.running) {
        show({ name: "factory-not-running", root: first.root });
      } else {
        await openDashboard(first.id);
      }
    }, 2_000);

    if (api.update_check) {
      updatePollId = clock.setInterval(async () => {
        await refreshUpdateBanner();
      }, 30 * 60 * 1000);

      factoriesPollId = clock.setInterval(async () => {
        try {
          await loadFactories();
        } catch {
          // ignore
        }
      }, 60 * 1000);
    }
  }

  return { start };
}
