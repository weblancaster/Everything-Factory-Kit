import type { Ctx } from "../ctx";
import { detectHarness } from "../harness/detect";
import { harnessAdapterById } from "../harness/registry";

export type HarnessStatus = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
  capabilities: string[];
  integrations: { id: string; capability: string; status: "missing" }[];
};

export function harnessStatus(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): HarnessStatus {
  const detection = detectHarness(env, ctx.root);
  const adapter = detection.id === "none" ? null : harnessAdapterById(detection.id, env);
  const capabilities = adapter?.capabilities() ?? [];
  const integrations = (adapter?.integrations ?? []).map((i) => ({ id: i.id, capability: i.capability, status: "missing" as const }));
  return {
    ...detection,
    capabilities,
    integrations,
  };
}
