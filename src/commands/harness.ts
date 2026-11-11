import { isAbsolute } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { detectHarness } from "../harness/detect";
import { evaluateHarnessGuard } from "../harness/guard";
import { harnessInstallStatus, installHarness, type InstallStatus, uninstallHarness } from "../harness/install";
import { harnessAdapterById, harnessAdapters } from "../harness/registry";

export type HarnessStatus = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
  capabilities: string[];
  integrations: { id: string; capability: string; status: InstallStatus }[];
};

export type HarnessFlags = { worktreeDir?: string };

export function harnessStatus(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): HarnessStatus {
  const detection = detectHarness(env, ctx.root);
  const adapter = detection.id === "none" ? null : harnessAdapterById(detection.id, env);
  const capabilities = adapter?.capabilities() ?? [];
  const installed = new Map(
    harnessInstallStatus(ctx.root, harnessAdapters(env)).map((row) => [`${row.harness}:${row.integration}`, row.status] as const),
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

export function harnessCommand(ctx: Ctx, argv: string[], opts: { harness?: string; only?: string; dryRun?: boolean }, env: NodeJS.ProcessEnv = process.env): unknown {
  const [subcommand] = argv;
  if (subcommand === undefined || subcommand === "--json") {
    return harnessStatus(ctx, env);
  }

  const targetHarness = opts.harness ?? detectHarness(env, ctx.root).id;
  if (targetHarness === "none") {
    throw new EfkError("USAGE", "no harness adapter selected", "Pass --harness <id> or set EFK_HARNESS_ADAPTER to a registered adapter.");
  }

  if (subcommand === "install") {
    return installHarness(ctx.root, { harness: targetHarness, only: opts.only, dryRun: opts.dryRun, adapters: harnessAdapters(env) });
  }

  if (subcommand === "uninstall") {
    return uninstallHarness(ctx.root, { harness: targetHarness, only: opts.only, dryRun: opts.dryRun, adapters: harnessAdapters(env) });
  }

  throw new EfkError("USAGE", "usage: efk harness [--json] | efk harness install [--harness <id>] [--only <integration>] [--dry-run] | efk harness uninstall [--harness <id>] [--only <integration>] [--dry-run] | efk harness guard [--worktree-dir <rel>]", "Run `efk --help`.");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function runHarnessGuardInput(rawInput: string, ctx: Ctx, flags: HarnessFlags): { code: number; stdout: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    const deny = { decision: "deny", rule: "invalid-input", reason: "stdin must be valid JSON" };
    return { code: 2, stdout: `${JSON.stringify(deny)}\n` };
  }
  const decision = evaluateHarnessGuard(parsed, { root: ctx.root, worktreeDir: flags.worktreeDir });
  if (decision.decision === "allow") return { code: 0, stdout: "" };
  return { code: 2, stdout: `${JSON.stringify(decision)}\n` };
}

export async function harnessGuard(ctx: Ctx, args: string[], flags: HarnessFlags): Promise<{ code: number; stdout: string }> {
  const [sub, ...rest] = args;
  if (sub !== "guard" || rest.length > 0) {
    throw new EfkError("USAGE", "usage: efk harness guard [--worktree-dir <rel>]", "Run `efk --help`.");
  }
  if (flags.worktreeDir && isAbsolute(flags.worktreeDir)) {
    throw new EfkError("USAGE", "--worktree-dir must be repo-relative", "Pass a relative path such as `.worktrees`.");
  }
  return runHarnessGuardInput(await readStdin(), ctx, flags);
}
