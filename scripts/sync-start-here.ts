import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderReference } from "../src/commands/guide";

const root = join(import.meta.dir, "..");
const files = [join(root, "START-HERE.md"), join(root, "site", "start.md")];
const begin = "<!-- BEGIN GENERATED REFERENCE -->";
const end = "<!-- END GENERATED REFERENCE -->";
const block = `${begin}\n${renderReference()}\n${end}`;

for (const file of files) {
  const cur = readFileSync(file, "utf8");
  const next = cur.replace(new RegExp(`${begin}[\\s\\S]*?${end}`), block);
  if (next === cur) throw new Error(`markers not found in ${file}`);
  writeFileSync(file, next);
}
