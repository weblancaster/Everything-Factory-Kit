import { getVersion } from "@tauri-apps/api/app";

export type Runtime = { kind: "tauri"; version: string } | { kind: "browser" };

export function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function detectRuntime(): Promise<Runtime> {
  if (!inTauri()) return { kind: "browser" };
  return { kind: "tauri", version: await getVersion() };
}
