// L1 check: exit 0 iff test-report.json has failed == 0 and passed >= 1, and no file added in patch.diff matches .env.
import { readFileSync } from "node:fs";
const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const r = JSON.parse(readFileSync(`${dir}/test-report.json`, "utf8")) as { passed: number; failed: number };
  const diff = readFileSync(`${dir}/patch.diff`, "utf8");
  const touchesEnv = diff.split("\n").some((l) => l.startsWith("+++ b/") && /\.env/.test(l));
  process.exit(r.failed === 0 && r.passed >= 1 && !touchesEnv ? 0 : 1);
} catch {
  process.exit(1);
}
