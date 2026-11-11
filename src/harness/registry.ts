import { detectHermes, hermesAdapter } from "./adapters/hermes";

export type HarnessId = "hermes" | "none";

export type HarnessDetection = {
  id: HarnessId;
  source: "override" | "env" | "none";
  signals: string[];
};

const REGISTERED = new Map([[hermesAdapter.id, hermesAdapter] as const]);

export function detectHarness(env: NodeJS.ProcessEnv): HarnessDetection {
  const override = env.EFK_HARNESS_ADAPTER?.trim().toLowerCase();
  if (override === "none") return { id: "none", source: "override", signals: ["EFK_HARNESS_ADAPTER=none"] };
  if (override && REGISTERED.has(override as "hermes")) {
    return { id: override as HarnessId, source: "override", signals: [`EFK_HARNESS_ADAPTER=${override}`] };
  }

  const hermes = detectHermes(env);
  if (hermes) return hermes;

  return { id: "none", source: "none", signals: [] };
}

export const HARNESS_ADAPTERS = [hermesAdapter] as const;
