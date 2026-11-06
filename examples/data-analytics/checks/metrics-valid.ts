// L1: metrics.csv header equals expected_columns.json, no empty cells, every number in report.md "## Key numbers" is in metrics.csv.
// Simple CSV only: comma-separated, no quoted commas.
import { readFileSync } from "node:fs";

const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const expected = JSON.parse(readFileSync(`${dir}/expected_columns.json`, "utf8")) as string[];
  const rows = readFileSync(`${dir}/metrics.csv`, "utf8").trim().split("\n").map((l) => l.split(",").map((c) => c.trim()));
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const headerOk = header.length === expected.length && header.every((h, i) => h === expected[i]);
  const noEmpty = body.length > 0 && body.every((r) => r.length === header.length && r.every((c) => c !== ""));
  const report = readFileSync(`${dir}/report.md`, "utf8");
  const section = /^## Key numbers\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(report)?.[1] ?? "";
  const nums = (section.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const cells = new Set(body.flat().map(Number));
  process.exit(headerOk && noEmpty && nums.length > 0 && nums.every((n) => cells.has(n)) ? 0 : 1);
} catch {
  process.exit(1);
}
