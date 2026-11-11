import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const startHere = join(root, "START-HERE.md");
const siteStart = join(root, "site", "start.md");

const content = readFileSync(startHere, "utf8");
if (content.includes("GENERATED REFERENCE")) {
  console.error("START-HERE.md contains a GENERATED REFERENCE marker");
  process.exit(1);
}

writeFileSync(siteStart, content);
