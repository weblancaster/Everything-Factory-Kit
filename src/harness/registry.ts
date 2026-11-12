import { claudeCodeAdapter } from "./adapters/claude-code";
import { hermesAdapter } from "./adapters/hermes";
import { piAdapter } from "./adapters/pi";
import type { HarnessAdapter } from "./types";

const PRODUCTION_ADAPTERS: readonly HarnessAdapter[] = [claudeCodeAdapter, hermesAdapter, piAdapter];

export function productionHarnessAdapterIds(): string[] {
  return PRODUCTION_ADAPTERS.map((adapter) => adapter.id);
}

const fakeHarnessAdapter: HarnessAdapter = {
  id: "fake",
  detect: (env) => (env.EFK_TEST_FAKE_HARNESS === "1" ? { signals: ["EFK_TEST_FAKE_HARNESS=1"] } : null),
  capabilities: () => ["model_env"],
  integrations: [],
};

const includeTestAdapters = (env: NodeJS.ProcessEnv): boolean => env.BUN_TEST === "1" || env.NODE_ENV === "test";

export function harnessAdapters(env: NodeJS.ProcessEnv = process.env): readonly HarnessAdapter[] {
  return includeTestAdapters(env) ? [fakeHarnessAdapter, ...PRODUCTION_ADAPTERS] : PRODUCTION_ADAPTERS;
}

export function harnessAdapterById(id: string, env: NodeJS.ProcessEnv = process.env): HarnessAdapter | null {
  return harnessAdapters(env).find((a) => a.id === id) ?? null;
}
