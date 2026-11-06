// L1 check: exit 0 iff sharpe >= 1.0 and max_drawdown <= 0.20 in backtest.json.
import { readFileSync } from "node:fs";
const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const b = JSON.parse(readFileSync(`${dir}/backtest.json`, "utf8")) as { sharpe: number; max_drawdown: number };
  process.exit(b.sharpe >= 1.0 && b.max_drawdown <= 0.2 ? 0 : 1);
} catch {
  process.exit(1);
}
