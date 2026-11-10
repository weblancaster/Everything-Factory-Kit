import { existsSync, unlinkSync } from "node:fs";
import type { Ctx } from "../ctx";
import { EfkError } from "../errors";
import { fpath } from "../ctx";
import { pidAlive, readCurrentLock, thisHost } from "../lock";
import { mutate } from "../state";
import { loadConfig } from "../config";
import { humanApprovalProof } from "../challenge";

export async function unlockForce(ctx: Ctx, opts: { byChat: boolean; quote?: string } = { byChat: false }): Promise<{ ok: true }> {
  let proof: { approved_via: "chat"; quote: string; quote_sha256: string } | null = null;
  if (opts.byChat) {
    const cfg = loadConfig(ctx);
    const p = await humanApprovalProof(ctx, cfg, "Force-unlock the board lock?", { byChat: true, quote: opts.quote });
    proof = { approved_via: "chat", quote: p.quote, quote_sha256: p.quote_sha256 };
  }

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
    tx.emit({ event: "LOCK_FORCED", error_code: "LOCK_FORCED", approved_via: proof?.approved_via ?? null, quote: proof?.quote ?? null, quote_sha256: proof?.quote_sha256 ?? null });
  });
  return { ok: true };
}
