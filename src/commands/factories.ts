import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { findFactoryById, forgetFactory, readFactories, reassignFactoryPort, resolveFactoriesPath, type FactoryEntry } from "../factories";
import { daemonStatus } from "./daemon";
import { getDaemonServiceStatus } from "./daemon-service";

export type FactoryRow = FactoryEntry & {
  running: boolean;
  missing: boolean;
  valid: boolean;
};

function isValidFactoryRoot(root: string): boolean {
  if (!existsSync(root)) return false;
  const st = statSync(root);
  if (!st.isDirectory()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  return existsSync(join(root, ".factory"));
}

function rowFor(ctx: Ctx, entry: FactoryEntry): FactoryRow {
  const missing = !existsSync(entry.root);
  const valid = !missing && isValidFactoryRoot(entry.root);
  const running = missing ? false : daemonStatus({ ...ctx, root: entry.root }).running;
  return { ...entry, running, missing, valid };
}

function formatRows(rows: FactoryRow[]): string {
  if (rows.length === 0) return "No registered factories.\n";
  const lines = rows.map((r) => {
    const state = [r.running ? "running" : "stopped", r.missing ? "missing" : null, r.valid ? "valid" : "invalid"].filter(Boolean).join(", ");
    return `${r.id}  ${basename(r.root)}  ${r.root}  port:${r.watch_port}  ${state}`;
  });
  return `${lines.join("\n")}\n`;
}

export type FactoriesFlags = { json?: boolean };

export function factories(ctx: Ctx, args: string[], flags: FactoriesFlags = {}): unknown {
  const [sub, id] = args;
  if (!sub) {
    const rows = readFactories().factories.map((entry) => rowFor(ctx, entry));
    if (flags.json) return { factories_path: resolveFactoriesPath(), factories: rows };
    return formatRows(rows);
  }

  if (sub === "forget") {
    if (!id) throw new EfkError("USAGE", "usage: efk factories forget <id>", "Run `efk --help`.");
    const entry = findFactoryById(id);
    if (!entry) throw new EfkError("FACTORY_UNKNOWN", `Factory ${id} is not registered.`, "Run `efk factories --json` to list known factories.");
    const status = getDaemonServiceStatus({ ...ctx, root: entry.root });
    if (status.installed) {
      throw new EfkError("DAEMON_INSTALLED", `Factory ${id} still has an installed daemon service.`, "Run `efk daemon uninstall` first.");
    }
    forgetFactory(id);
    return { ok: true };
  }

  if (sub === "reassign-port") {
    if (!id) throw new EfkError("USAGE", "usage: efk factories reassign-port <id>", "Run `efk --help`.");
    const entry = reassignFactoryPort(id);
    return { ok: true, id: entry.id, watch_port: entry.watch_port };
  }

  throw new EfkError("USAGE", "usage: efk factories [--json] | efk factories forget <id> | efk factories reassign-port <id>", "Run `efk --help`.");
}
