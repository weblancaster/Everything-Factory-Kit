import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { buildHermesInstallFiles } from "../harness/adapters/hermes";
import { detectHarness } from "../harness/detect";
import { evaluateHarnessGuard } from "../harness/guard";
import { harnessAdapterById } from "../harness/registry";

export type HarnessStatus = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
  capabilities: string[];
  integrations: { id: string; capability: string; status: "missing" }[];
};

export type HarnessFlags = { worktreeDir?: string };

const installFilesFor = (ctx: Ctx, harness: string) => {
  if (harness !== "hermes") throw new EfkError("HARNESS_UNKNOWN", `unknown harness adapter: ${harness}`);
  const configPath = join(ctx.root, ".factory", "efk.yaml");
  if (!existsSync(configPath)) return buildHermesInstallFiles([]);
  const raw = Bun.YAML.parse(readFileSync(configPath, "utf8")) as { roles?: { id?: string }[] };
  const roleIds = (raw.roles ?? []).map((r) => (typeof r.id === "string" ? r.id : "")).filter(Boolean);
  return buildHermesInstallFiles(roleIds);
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

export function harnessInstall(ctx: Ctx, opts: { harness?: string; dryRun?: boolean }): { harness: string; dry_run: boolean; files: string[] } {
  const harness = opts.harness ?? "hermes";
  const files = installFilesFor(ctx, harness);
  if (!opts.dryRun) {
    for (const file of files) {
      const abs = join(ctx.root, file.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `${file.content}\n`);
    }
  }
  return { harness, dry_run: Boolean(opts.dryRun), files: files.map((f) => f.path) };
}

export function harnessUninstall(ctx: Ctx, opts: { harness?: string; dryRun?: boolean }): { harness: string; dry_run: boolean; files: string[] } {
  const harness = opts.harness ?? "hermes";
  const files = installFilesFor(ctx, harness);
  if (!opts.dryRun) for (const file of files) rmSync(join(ctx.root, file.path), { force: true });
  return { harness, dry_run: Boolean(opts.dryRun), files: files.map((f) => f.path) };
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
