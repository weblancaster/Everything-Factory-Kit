// Usage: bun scripts/test-durations.ts <log>...  -> prints tests with p95 >= 2.5s and a suggested limit.
const runs = new Map<string, number[]>();
for (const f of process.argv.slice(2)) {
  for (const l of (await Bun.file(f).text()).replace(/\u001B\[[0-9;]*m/g, "").split("\n")) {
    const m = /^\((?:pass|fail)\) (.+) \[([0-9.]+)(ms|s)\]$/.exec(l.trim());
    if (!m?.[1] || !m[2]) continue;
    const ms = Number(m[2]) * (m[3] === "s" ? 1000 : 1);
    runs.set(m[1], [...(runs.get(m[1]) ?? []), ms]);
  }
}
for (const [name, v] of [...runs].sort((a, b) => Math.max(...b[1]) - Math.max(...a[1]))) {
  const s = [...v].sort((a, b) => a - b);
  const p95 = s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? 0;
  if (p95 < 2500) continue;
  const limit = Math.max(5000, Math.ceil((3 * p95) / 1000) * 1000);
  console.log(`${Math.round(p95)}\t${limit}${limit > 60000 ? "\tTOO_SLOW" : ""}\t${name}`);
}
