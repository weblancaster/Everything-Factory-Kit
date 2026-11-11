import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { harnessInstallStatus, installHarness, REGISTERED_HARNESS_ADAPTERS, uninstallHarness } from "../harness/install";

const defaultHarness = (): string => REGISTERED_HARNESS_ADAPTERS[0]?.id ?? "none";

export function harnessCommand(ctx: Ctx, argv: string[], opts: { harness?: string; only?: string; dryRun?: boolean; json?: boolean }): unknown {
  const [subcommand] = argv;
  if (subcommand === undefined || subcommand === "--json") {
    return {
      detected: { id: "none", source: "none", signals: [] as string[] },
      adapters: REGISTERED_HARNESS_ADAPTERS.map((a) => ({ id: a.id, capabilities: a.capabilities() })),
      integrations: harnessInstallStatus(ctx.root),
    };
  }

  if (subcommand === "install") {
    const harness = opts.harness ?? defaultHarness();
    return installHarness(ctx.root, { harness, only: opts.only, dryRun: opts.dryRun });
  }

  if (subcommand === "uninstall") {
    const harness = opts.harness ?? defaultHarness();
    return uninstallHarness(ctx.root, { harness, only: opts.only, dryRun: opts.dryRun });
  }

  throw new EfkError("USAGE", "usage: efk harness [--json] | efk harness install [--harness <id>] [--only <integration>] [--dry-run] | efk harness uninstall [--harness <id>] [--only <integration>] [--dry-run]", "Run `efk --help`.");
}
