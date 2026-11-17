import { useEffect, useState } from "react";
import { detectRuntime, type Runtime } from "./runtime";

export function runtimeLabel(rt: Runtime | null): string {
  if (rt === null) return "Starting…";
  return rt.kind === "tauri" ? `Desktop app v${rt.version}` : "Browser preview";
}

export function AppView({ runtime }: { runtime: Runtime | null }) {
  return (
    <main className="app">
      <h1>EFK Desktop</h1>
      <p className="runtime" data-testid="runtime">{runtimeLabel(runtime)}</p>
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
