import { existsSync, unlinkSync } from "node:fs";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { fpath } from "../ctx";
import { pidAlive, readCurrentLock, thisHost } from "../lock";
import { mutate } from "../state";

export function unlockForce(ctx: Ctx): { ok: true } {
  const lockPath = fpath(ctx, "lock");
  if (!existsSync(lockPath)) return { ok: true };
  const m = readCurrentLock(ctx);
  if (m && (m.host === null || m.host === thisHost()) && m.pid > 0 && pidAlive(m.pid))
    throw new EfkError("LOCK_HELD_LOCALLY", `Lock is held by local live pid ${m.pid}.`, "Stop that process first.");
  try {
    unlinkSync(lockPath);
  } catch {
    /* raced */
  }
  mutate(ctx, (tx) => {
    tx.emit({ event: "LOCK_FORCED", error_code: "LOCK_FORCED" });
  });
  return { ok: true };
}
