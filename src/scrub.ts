const R = "[REDACTED]";
export const SECRET_PLAIN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/g,
  /\bxox[bp]-[A-Za-z0-9-]{10,}/g,
];
export const SECRET_KV_PATTERN = /\b(key|token|secret|password)(\s*[=:]\s*)["']?[A-Za-z0-9+/=_-]{32,}["']?/gi;

export function hasSecretPattern(s: string): boolean {
  if (SECRET_KV_PATTERN.test(s)) {
    SECRET_KV_PATTERN.lastIndex = 0;
    return true;
  }
  for (const p of SECRET_PLAIN_PATTERNS) {
    if (p.test(s)) {
      p.lastIndex = 0;
      return true;
    }
    p.lastIndex = 0;
  }
  return false;
}

export function scrubString(s: string): string {
  let out = s.replace(SECRET_KV_PATTERN, (_m, k: string, sep: string) => `${k}${sep}${R}`);
  SECRET_KV_PATTERN.lastIndex = 0;
  for (const p of SECRET_PLAIN_PATTERNS) {
    out = out.replace(p, R);
    p.lastIndex = 0;
  }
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
