import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Hash of several files in order; a missing file hashes as "MISSING" so deleting one is also a change. */
export function sha256Files(paths: readonly string[]): string {
  const h = createHash("sha256");
  for (const p of paths) {
    h.update(`${p}\0`);
    h.update(existsSync(p) ? readFileSync(p) : "MISSING");
    h.update("\0");
  }
  return h.digest("hex");
}
