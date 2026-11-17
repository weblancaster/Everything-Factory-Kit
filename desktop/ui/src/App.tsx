import { useEffect, useState } from "react";
import { detectRuntime, type Runtime } from "./runtime";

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
  useEffect(() => {
    detectRuntime().then(setRuntime, () => setRuntime({ kind: "browser" }));
  }, []);
  return <AppView runtime={runtime} />;
}
