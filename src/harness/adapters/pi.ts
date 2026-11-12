import type { HarnessAdapter, HarnessFs } from "../types";

export function detectPi(env: NodeJS.ProcessEnv, _fs: HarnessFs): { signals: string[] } | null {
  const signals: string[] = [];

  const piModel = env.PI_MODEL?.trim();
  if (piModel) signals.push("PI_MODEL");

  const codingAgent = env.PI_CODING_AGENT?.trim().toLowerCase();
  if (codingAgent === "true") signals.push("PI_CODING_AGENT=true");

  const aiAgent = env.AI_AGENT?.trim().toLowerCase();
  if (aiAgent === "pi") signals.push("AI_AGENT=pi");

  return signals.length > 0 ? { signals } : null;
}

export const piAdapter: HarnessAdapter = {
  id: "pi",
  detect: detectPi,
  capabilities: () => ["model_env"],
  integrations: [],
};
