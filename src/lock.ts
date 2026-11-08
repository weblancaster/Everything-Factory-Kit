import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { EfkError } from "./errors";
import { fpath, type Ctx } from "./ctx";

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type Lock = { recovered: boolean; release: () => void };
export type LockMeta = { pid: number; host: string | null; started_at: string | null };

export const thisHost = () => os.hostname();

function readLock(path: string): LockMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LockMeta>;
    if (typeof parsed.pid !== "number") return null;
    return {
      pid: parsed.pid,
      started_at: typeof parsed.started_at === "string" ? parsed.started_at : null,
      host: typeof parsed.host === "string" ? parsed.host : null,
    };
  } catch {
    return null;
  }
}

/** Atomic link lock. Waits with bounded backoff (<=5s). Never auto-recovers foreign-host locks. */
export function acquireLock(ctx: Ctx): Lock {
  const path = fpath(ctx, "lock");
  const host = thisHost();
  const deadline = Date.now() + 5000;
  let recovered = false;

  for (;;) {
    const tmp = fpath(ctx, `lock.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`);
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, host, started_at: ctx.now().toISOString() }));
    try {
      linkSync(tmp, path);
      unlinkSync(tmp);
      return {
        recovered,
        release: () => {
          try {
            unlinkSync(path);
          } catch {
            /* already gone */
          }
        },
      };
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* noop */
      }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const m = readLock(path);
      if (m && m.pid > 0 && (m.host === null || m.host === host)) {
        if (pidAlive(m.pid)) {
          if (m.pid === process.pid)
            throw new EfkError("BOARD_LOCKED", `Board is locked by live pid ${m.pid}.`, "Wait for it to finish, then retry.", 75);
          if (Date.now() >= deadline)
            throw new EfkError("BOARD_LOCKED", `Board is locked by live pid ${m.pid}.`, "Wait for it to finish, then retry.", 75);
          const wait = Math.min(250, Math.max(25, deadline - Date.now()));
          // eslint-disable-next-line no-await-in-loop
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
          continue;
        }
        try {
          unlinkSync(path);
          recovered = true;
          continue;
        } catch {
          /* raced */
        }
      }
      if (Date.now() >= deadline)
        throw new EfkError("BOARD_LOCKED", "Board is locked by another process.", "Wait, or run `efk unlock --force`.", 75);
      const wait = Math.min(250, Math.max(25, deadline - Date.now()));
      // eslint-disable-next-line no-await-in-loop
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

export function readCurrentLock(ctx: Ctx): LockMeta | null {
  const path = fpath(ctx, "lock");
  if (!existsSync(path)) return null;
  return readLock(path);
}
