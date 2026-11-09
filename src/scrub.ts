const R = "[REDACTED]";
const PLAIN: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/g,
  /\bxox[bp]-[A-Za-z0-9-]{10,}/g,
];
const KV = /\b(key|token|secret|password)(\s*[=:]\s*)["']?[A-Za-z0-9+/=_-]{32,}["']?/gi;
export const SECRET_NAME_PATTERN = /\b(?:[A-Z_]*(?:TOKEN|SECRET|API_KEY)|password)\b/i;

export function scrubString(s: string): string {
  let out = s.replace(KV, (_m, k: string, sep: string) => `${k}${sep}${R}`);
  for (const p of PLAIN) out = out.replace(p, R);
  return out;
}

/** Scrubs every string in a JSON-shaped value. */
export function scrubValue<T>(v: T): T {
  if (typeof v === "string") return scrubString(v) as T;
  if (Array.isArray(v)) return v.map(scrubValue) as T;
  if (typeof v === "object" && v !== null) {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) o[k] = scrubValue(val);
    return o as T;
  }
  return v;
}
