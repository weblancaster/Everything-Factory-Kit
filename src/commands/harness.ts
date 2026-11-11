import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { buildHermesInstallFiles } from "../harness/adapters/hermes";
import { detectHarness } from "../harness/detect";
import { harnessAdapterById } from "../harness/registry";

export type HarnessStatus = {
  id: string;
  source: "override" | "env" | "none";
  signals: string[];
  capabilities: string[];
  integrations: { id: string; capability: string; status: "missing" }[];
};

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
