import { useEffect, useState } from "react";
import { detectRuntime, type Runtime } from "./runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Gallery } from "./gallery/Gallery";
import { OverviewScreen } from "./screens/OverviewScreen";
import { EfkSyncNotice } from "./efkUpdate";
import { useNotifier } from "./useNotifier";

function NotifierHost() {
  useNotifier();
  return null;
}

export type Route = "gallery" | "board" | "factories" | "home";

export function routeFor(hash: string): Route {
  if (hash === "#gallery") return "gallery";
  if (hash === "#board" || hash.startsWith("#board?") || /^#f\/[^/]+\/board(\?|$)/.test(hash)) return "board";
  if (hash === "#factories" || hash.startsWith("#factories?")) return "factories";
  return "home";
}

/** Browser-preview fixture name from `#overview?state=<name>`. */
export function previewStateFor(hash: string): string {
  const q = hash.lastIndexOf("?");
  const m = q < 0 ? null : hash.slice(q).match(/[?&]state=([a-z]+)/);
  return m ? m[1] : "full";
}

const queryClient = new QueryClient();

export function runtimeLabel(rt: Runtime | null): string {
  if (rt === null) return "Starting…";
  return rt.kind === "tauri" ? `Desktop app v${rt.version}` : "Browser preview";
}

export function AppView({ runtime }: { runtime: Runtime | null }) {
  return (
    <main className="grid min-h-screen place-content-center bg-canvas text-center text-ink">
      <h1 className="text-display font-semibold leading-tight tracking-tight">EFK Desktop</h1>
      <p className="text-label text-ink-2" data-testid="runtime">{runtimeLabel(runtime)}</p>
    </main>
  );
}

export function App() {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [hash, setHash] = useState(() => window.location.hash);
  const route = routeFor(hash);
  useEffect(() => {
    detectRuntime().then(setRuntime, () => setRuntime({ kind: "browser" }));
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (route === "gallery") return <Gallery />;
  if (runtime === null) return <AppView runtime={runtime} />;
  return (
    <QueryClientProvider client={queryClient}>
      <OverviewScreen hash={hash} previewState={previewStateFor(hash)} />
      <EfkSyncNotice />
      <NotifierHost />
    </QueryClientProvider>
  );
}
