import { useEffect, useRef } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { isPermissionGranted, onAction, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { factoriesQueryOptions, isUsable, listOverviewOptions, type FactoryRow } from "./factories";
import { FailureStreak } from "./overview";
import { inTauri } from "./runtime";
import { useNotifyEnabled } from "./notifySetting";
import { buildSnapshot, notifierFor, pushIfEnabled, tracksNotificationClicks, type Notifier, type NotifyDeps } from "./notifier";
import { createAttention, playChime, selectedFactory, type Attention, type AttentionDeps } from "./attention";
import { readLastFactory } from "./routes";

/** Notification deps for the Tauri shell; no click listener on macOS (see tracksNotificationClicks). */
export function tauriDeps(userAgent: string): NotifyDeps {
  return {
    isPermissionGranted,
    requestPermission,
    send: (n) => sendNotification(n),
    onAction: tracksNotificationClicks(userAgent)
      ? async (handler) => {
          const l = await onAction(handler);
          return () => void l.unregister();
        }
      : undefined,
    focusWindow: async () => {
      const w = getCurrentWindow();
      await w.show();
      await w.setFocus();
    },
  };
}

let audio: AudioContext | undefined;

function attentionDeps(rows: () => FactoryRow[]): AttentionDeps {
  return {
    setBadge: (count) => getCurrentWindow().setBadgeCount(count),
    chime: () => {
      try {
        void playChime((audio ??= new AudioContext())).catch(() => undefined);
      } catch {
        // no audio output: the badge and the notification still tell the user
      }
    },
    hasFocus: () => document.hasFocus(),
    selected: () => selectedFactory(window.location.hash, rows(), readLastFactory()),
  };
}

/** Sends an OS notification for each task state change, keeps the dock badge at the needs-you + blocked total and chimes when something newly needs you. Desktop app only; inert in a browser preview. */
export function useNotifier(): void {
  const tauri = inTauri();
  const [enabled] = useNotifyEnabled();
  const notifier = useRef<Notifier | null>(null);
  const streaks = useRef(new Map<string, FailureStreak>());
  if (tauri && !notifier.current) notifier.current = notifierFor(tauri, () => tauriDeps(navigator.userAgent));
  const attention = useRef<Attention | null>(null);
  const rows = useRef<FactoryRow[]>([]);
  if (tauri && !attention.current) attention.current = createAttention(attentionDeps(() => rows.current));

  const factories = useQuery({ ...factoriesQueryOptions(), refetchIntervalInBackground: true, enabled: tauri });
  const usable = (factories.data ?? []).filter(isUsable);
  rows.current = usable;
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

  useEffect(() => {
    const a = attention.current;
    return () => void a?.dispose();
  }, []);

  const stamp = results.map((q) => q.dataUpdatedAt).join(",");
  useEffect(() => {
    const snap = buildSnapshot(usable, results);
    if (notifier.current) void pushIfEnabled(notifier.current, enabled, snap).catch(() => undefined);
    if (attention.current) void attention.current.push(snap, enabled).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, enabled]);
}
