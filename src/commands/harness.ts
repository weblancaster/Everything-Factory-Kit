import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { detectHarness } from "../harness/detect";
import { harnessInstallStatus, installHarness, REGISTERED_HARNESS_ADAPTERS, type InstallStatus, uninstallHarness } from "../harness/install";
import { harnessAdapterById } from "../harness/registry";

export type HarnessStatus = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
  capabilities: string[];
  integrations: { id: string; capability: string; status: InstallStatus }[];
};

export function harnessStatus(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): HarnessStatus {
  const detection = detectHarness(env, ctx.root);
  const adapter = detection.id === "none" ? null : harnessAdapterById(detection.id, env);
  const capabilities = adapter?.capabilities() ?? [];
  const installed = new Map(
    harnessInstallStatus(ctx.root).map((row) => [`${row.harness}:${row.integration}`, row.status] as const),
  );
  const adapterId = adapter?.id ?? "";
  const integrations = (adapter?.integrations ?? []).map((i) => ({
    id: i.id,
    capability: i.capability,
    status: installed.get(`${adapterId}:${i.id}`) ?? "missing",
  }));
  return {
    ...detection,
    capabilities,
    integrations,
  };
}

export function harnessCommand(ctx: Ctx, argv: string[], opts: { harness?: string; only?: string; dryRun?: boolean; json?: boolean }, env: NodeJS.ProcessEnv = process.env): unknown {
  const [subcommand] = argv;
  if (subcommand === undefined || subcommand === "--json") {
    return harnessStatus(ctx, env);
  }

  const targetHarness = opts.harness ?? detectHarness(env, ctx.root).id;
  if (targetHarness === "none") {
    throw new EfkError("USAGE", "no harness adapter selected", "Pass --harness <id> or set EFK_HARNESS_ADAPTER to a registered adapter.");
  }

  if (subcommand === "install") {
    return installHarness(ctx.root, { harness: targetHarness, only: opts.only, dryRun: opts.dryRun, adapters: REGISTERED_HARNESS_ADAPTERS });
  }

  if (subcommand === "uninstall") {
    return uninstallHarness(ctx.root, { harness: targetHarness, only: opts.only, dryRun: opts.dryRun, adapters: REGISTERED_HARNESS_ADAPTERS });
  }

  throw new EfkError("USAGE", "usage: efk harness [--json] | efk harness install [--harness <id>] [--only <integration>] [--dry-run] | efk harness uninstall [--harness <id>] [--only <integration>] [--dry-run]", "Run `efk --help`.");
}
