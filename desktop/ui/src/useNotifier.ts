import { useEffect, useRef } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { isPermissionGranted, onAction, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { factoriesQueryOptions, isUsable, listOverviewOptions } from "./factories";
import { FailureStreak } from "./overview";
import { inTauri } from "./runtime";
import { useNotifyEnabled } from "./notifySetting";
import { buildSnapshot, notifierFor, pushIfEnabled, type Notifier, type NotifyDeps } from "./notifier";

function tauriDeps(): NotifyDeps {
  return {
    isPermissionGranted,
    requestPermission,
    send: (n) => sendNotification(n),
    onAction: async (handler) => {
      const l = await onAction(handler);
      return () => void l.unregister();
    },
    focusWindow: async () => {
      const w = getCurrentWindow();
      await w.show();
      await w.setFocus();
    },
  };
}

/** Sends an OS notification for each task state change. Desktop app only; inert in a browser preview. */
export function useNotifier(): void {
  const tauri = inTauri();
  const [enabled] = useNotifyEnabled();
  const notifier = useRef<Notifier | null>(null);
  const streaks = useRef(new Map<string, FailureStreak>());
  if (tauri && !notifier.current) notifier.current = notifierFor(tauri, tauriDeps);

  const factories = useQuery({ ...factoriesQueryOptions(), refetchIntervalInBackground: true, enabled: tauri });
  const usable = (factories.data ?? []).filter(isUsable);
  const results = useQueries({
    queries: usable.map((r) => {
      let s = streaks.current.get(r.id);
      if (!s) streaks.current.set(r.id, (s = new FailureStreak()));
      return { ...listOverviewOptions(r.id, s), refetchIntervalInBackground: true, enabled: tauri };
    }),
  });

  useEffect(() => {
    const n = notifier.current;
    if (!n) return;
    void n.start();
    return () => n.dispose();
  }, []);

  const stamp = results.map((q) => q.dataUpdatedAt).join(",");
  useEffect(() => {
    if (notifier.current) void pushIfEnabled(notifier.current, enabled, buildSnapshot(usable, results)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, enabled]);
}
