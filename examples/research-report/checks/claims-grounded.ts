// L1: every claim has a source_url and a quote that appears in report.md; report has ## Summary and ## Sources.
import { readFileSync } from "node:fs";

const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const report = readFileSync(`${dir}/report.md`, "utf8");
  const claims = JSON.parse(readFileSync(`${dir}/claims.json`, "utf8")) as { claim: string; source_url?: string; quote?: string }[];
  const grounded = claims.length > 0 && claims.every((c) => !!c.source_url && !!c.quote && report.includes(c.quote));
  const sections = /^## Summary$/m.test(report) && /^## Sources$/m.test(report);
  process.exit(grounded && sections ? 0 : 1);
} catch {
  process.exit(1);
}
