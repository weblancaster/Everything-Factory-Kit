import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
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

/** O_EXCL lock file. A live holder => BOARD_LOCKED (75); a dead holder's lock is removed and reported. */
export function acquireLock(ctx: Ctx): Lock {
  const path = fpath(ctx, "lock");
  let recovered = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, started_at: ctx.now().toISOString() }));
      closeSync(fd);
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
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = -1;
      try {
        pid = (JSON.parse(readFileSync(path, "utf8")) as { pid?: number }).pid ?? -1;
      } catch {
        /* unreadable lock counts as stale */
      }
      if (pid > 0 && pidAlive(pid))
        throw new EfkError("BOARD_LOCKED", `Board is locked by live pid ${pid}.`, "Wait for it to finish, then retry.", 75);
      try {
        unlinkSync(path);
      } catch {
        /* raced with another recoverer */
      }
      recovered = true;
    }
  }
  throw new EfkError("BOARD_LOCKED", "Could not acquire the board lock.", "Retry.", 75);
}
