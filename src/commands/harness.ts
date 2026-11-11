import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { detectHarness } from "../harness/registry";

type HarnessOpts = {
  harness?: string;
  only?: string;
  dryRun?: boolean;
  json?: boolean;
};

function detectWithOverride(override: string | undefined): ReturnType<typeof detectHarness> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (override) env.EFK_HARNESS_ADAPTER = override;
  return detectHarness(env);
}

function validateNoUnsupportedOnly(only: string | undefined): void {
  if (!only) return;
  throw new EfkError("USAGE", "no harness integrations are installable", "Run `efk harness --json` to inspect available capabilities and integrations.");
}

export function harnessCommand(ctx: Ctx, argv: string[], opts: HarnessOpts): unknown {
  const [subcommand] = argv;

  if (!subcommand || subcommand === "--json") {
    const status = detectWithOverride(opts.harness);
    return opts.json === false ? status : status;
  }

  if (subcommand === "install") {
    validateNoUnsupportedOnly(opts.only);
    const status = detectWithOverride(opts.harness);
    const files = status.install.files;

    if (!opts.dryRun) {
      for (const file of files) {
        const abs = join(ctx.root, file.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, file.content);
      }
    }

    return {
      harness: status.id,
      files: files.map((f) => f.path),
      dry_run: Boolean(opts.dryRun),
    };
  }

  if (subcommand === "uninstall") {
    validateNoUnsupportedOnly(opts.only);
    const status = detectWithOverride(opts.harness);
    return {
      harness: status.id,
      removed: [] as string[],
      dry_run: Boolean(opts.dryRun),
    };
  }

  throw new EfkError("USAGE", "usage: efk harness [--json] | efk harness install [--harness <id>] [--only <integration>] [--dry-run] | efk harness uninstall [--harness <id>] [--only <integration>] [--dry-run]", "Run `efk --help`.");
}
