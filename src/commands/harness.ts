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

export type HarnessInstallResult = {
  harness: string;
  dry_run: boolean;
  files: { path: string; content: string }[];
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

export function harnessInstall(ctx: Ctx, opts: { harness?: string; only?: string; dryRun?: boolean }, env: NodeJS.ProcessEnv = process.env): HarnessInstallResult {
  const selectedId = opts.harness?.trim() || detectHarness(env, ctx.root).id;
  const adapter = selectedId === "none" ? null : harnessAdapterById(selectedId, env);
  const integrations = (adapter?.integrations ?? []).filter((integration) => !opts.only || integration.id === opts.only);
  const files = integrations.flatMap((integration) => integration.files(ctx.root));
  return {
    harness: adapter?.id ?? "none",
    dry_run: opts.dryRun ?? false,
    files,
  };
}
