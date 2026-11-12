import { createHash } from "node:crypto";
import { closeSync, chmodSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join, resolve, basename } from "node:path";
import { EfkError } from "./errors";
import { pidAlive } from "./lock";
import { resolveUserConfigPath } from "./user-config";

export const FACTORIES_VERSION = 1;
export const DEFAULT_WATCH_PORT = 4747;

export type FactoryEntry = {
  id: string;
  name: string;
  root: string;
  watch_port: number;
  created_at: string;
  updated_at: string;
};

export type FactoriesFile = {
  version: 1;
  factories: FactoryEntry[];
};

function serviceNameForRoot(absRoot: string): string {
  const hash = createHash("sha256").update(absRoot).digest("hex").slice(0, 8);
  return `efk-${hash}`;
}

function parseFactories(path: string, raw: string): FactoriesFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} is not valid JSON.`, "Fix or remove the file, then retry.");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} must be a JSON object.`, "Fix or remove the file, then retry.");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== FACTORIES_VERSION) {
    throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has unsupported version.`, "Fix or remove the file, then retry.");
  }
  if (!Array.isArray(rec.factories)) {
    throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has invalid factories list.`, "Fix or remove the file, then retry.");
  }

  const seenRoots = new Set<string>();
  const out: FactoryEntry[] = [];
  for (const row of rec.factories) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid entry.`, "Fix or remove the file, then retry.");
    }
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.trim() === "") throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid id.`, "Fix or remove the file, then retry.");
    if (typeof r.name !== "string" || r.name.trim() === "") throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid name.`, "Fix or remove the file, then retry.");
    if (typeof r.root !== "string" || r.root.trim() === "" || !isAbsolute(r.root)) throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid root.`, "Fix or remove the file, then retry.");
    if (typeof r.watch_port !== "number" || !Number.isInteger(r.watch_port) || r.watch_port <= 0) throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid watch_port.`, "Fix or remove the file, then retry.");
    if (typeof r.created_at !== "string" || Number.isNaN(Date.parse(r.created_at))) throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid created_at.`, "Fix or remove the file, then retry.");
    if (typeof r.updated_at !== "string" || Number.isNaN(Date.parse(r.updated_at))) throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has an invalid updated_at.`, "Fix or remove the file, then retry.");

    const root = r.root;
    if (seenRoots.has(root)) {
      throw new EfkError("REGISTRY_CORRUPT", `Factory registry ${path} has duplicate roots.`, "Fix or remove the file, then retry.");
    }
    seenRoots.add(root);

    out.push({
      id: r.id,
      name: r.name,
      root,
      watch_port: r.watch_port,
      created_at: r.created_at,
      updated_at: r.updated_at,
    });
  }

  return { version: 1, factories: out };
}

function filePathFromEnv(): string {
  const fromEnv = process.env.EFK_FACTORIES?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(dirname(resolveUserConfigPath()), "factories.json");
}

export function resolveFactoriesPath(): string {
  return filePathFromEnv();
}

function canonicalRoot(root: string): string {
  return realpathSync(resolve(root));
}

function canonicalizeStoredRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function readOrDefault(path: string): FactoriesFile {
  if (!existsSync(path)) return { version: 1, factories: [] };
  const text = readFileSync(path, "utf8");
  return parseFactories(path, text);
}

function tryPort(port: number): boolean {
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch() {
        return new Response("ok");
      },
    });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

function pickWatchPort(held: Set<number>, exclude?: number): number {
  for (let port = DEFAULT_WATCH_PORT; port < 65535; port++) {
    if (exclude !== undefined && port === exclude) continue;
    if (held.has(port)) continue;
    if (!tryPort(port)) continue;
    return port;
  }
  throw new EfkError("PORT_IN_USE", "No free watch port is available.", "Close some local listeners and retry.");
}

function writeAtomic(path: string, payload: FactoriesFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.factories.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`);
  const body = `${JSON.stringify(payload, null, 2)}\n`;

  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, body, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);

  try {
    const dirFd = openSync(dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // best-effort dir fsync
  }
}

type LockMeta = { pid: number; host: string | null; started_at: string | null };

function readLock(path: string): LockMeta | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LockMeta>;
    if (typeof raw.pid !== "number") return null;
    return {
      pid: raw.pid,
      host: typeof raw.host === "string" ? raw.host : null,
      started_at: typeof raw.started_at === "string" ? raw.started_at : null,
    };
  } catch {
    return null;
  }
}

function acquireFileLock(lockPath: string): { release: () => void } {
  const host = os.hostname();
  const deadline = Date.now() + 30_000;

  for (;;) {
    const tmp = `${lockPath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, host, started_at: new Date().toISOString() }));
    try {
      linkSync(tmp, lockPath);
      unlinkSync(tmp);
      return {
        release: () => {
          try {
            unlinkSync(lockPath);
          } catch {
            // noop
          }
        },
      };
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // noop
      }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const meta = readLock(lockPath);
      if (meta && meta.pid > 0 && (meta.host === null || meta.host === host)) {
        if (pidAlive(meta.pid)) {
          if (Date.now() >= deadline) {
            throw new EfkError("BOARD_LOCKED", "Factory registry lock is held by another local process.", "Retry after that process exits.", 75);
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          continue;
        }
        try {
          unlinkSync(lockPath);
          continue;
        } catch {
          // raced
        }
      }
      if (Date.now() >= deadline) {
        throw new EfkError("BOARD_LOCKED", "Factory registry lock is held.", "Retry after the lock clears.", 75);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function withRegistryLock<T>(path: string, fn: (doc: FactoriesFile) => T): T {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = acquireFileLock(lockPath);
  try {
    const doc = readOrDefault(path);
    const result = fn(doc);
    writeAtomic(path, doc);
    return result;
  } finally {
    lock.release();
  }
}

function indexOfRoot(doc: FactoriesFile, root: string): number {
  const target = canonicalRoot(root);
  for (let i = 0; i < doc.factories.length; i++) {
    const row = doc.factories[i]!;
    if (canonicalizeStoredRoot(row.root) === target) return i;
  }
  return -1;
}

export function readFactories(): FactoriesFile {
  return readOrDefault(resolveFactoriesPath());
}

export function findFactoryByRoot(root: string): FactoryEntry | null {
  const doc = readFactories();
  const idx = indexOfRoot(doc, root);
  return idx >= 0 ? doc.factories[idx]! : null;
}

export function findFactoryById(id: string): FactoryEntry | null {
  const doc = readFactories();
  return doc.factories.find((f) => f.id === id) ?? null;
}

export function upsertFactory(root: string): FactoryEntry {
  const path = resolveFactoriesPath();
  const realRoot = canonicalRoot(root);
  return withRegistryLock(path, (doc) => {
    const now = new Date().toISOString();
    const idx = indexOfRoot(doc, realRoot);
    if (idx >= 0) {
      const prev = doc.factories[idx]!;
      const next: FactoryEntry = {
        ...prev,
        id: serviceNameForRoot(realRoot),
        name: basename(realRoot),
        root: realRoot,
        updated_at: now,
      };
      doc.factories[idx] = next;
      return next;
    }

    const held = new Set(doc.factories.map((f) => f.watch_port));
    const created: FactoryEntry = {
      id: serviceNameForRoot(realRoot),
      name: basename(realRoot),
      root: realRoot,
      watch_port: pickWatchPort(held),
      created_at: now,
      updated_at: now,
    };
    doc.factories.push(created);
    return created;
  });
}

export function forgetFactory(id: string): FactoryEntry {
  const path = resolveFactoriesPath();
  return withRegistryLock(path, (doc) => {
    const idx = doc.factories.findIndex((f) => f.id === id);
    if (idx < 0) throw new EfkError("FACTORY_UNKNOWN", `Factory ${id} is not registered.`, "Run `efk factories --json` to list known factories.");
    const [removed] = doc.factories.splice(idx, 1);
    return removed!;
  });
}

export function reassignFactoryPort(id: string): FactoryEntry {
  const path = resolveFactoriesPath();
  return withRegistryLock(path, (doc) => {
    const idx = doc.factories.findIndex((f) => f.id === id);
    if (idx < 0) throw new EfkError("FACTORY_UNKNOWN", `Factory ${id} is not registered.`, "Run `efk factories --json` to list known factories.");
    const row = doc.factories[idx]!;
    const held = new Set(doc.factories.filter((_, i) => i !== idx).map((f) => f.watch_port));
    const nextPort = pickWatchPort(held, row.watch_port);
    const next: FactoryEntry = {
      ...row,
      watch_port: nextPort,
      updated_at: new Date().toISOString(),
    };
    doc.factories[idx] = next;
    return next;
  });
}

export function fileMode(path: string): number | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  return st.mode & 0o777;
}
