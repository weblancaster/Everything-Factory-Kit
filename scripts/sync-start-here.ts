import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderReference } from "../src/commands/guide";

const root = join(import.meta.dir, "..");
const startHere = join(root, "START-HERE.md");
const siteStart = join(root, "site", "start.md");
const begin = "<!-- BEGIN GENERATED REFERENCE -->";
const end = "<!-- END GENERATED REFERENCE -->";
const block = `${begin}\n${renderReference()}\n${end}`;

const cur = readFileSync(startHere, "utf8");
const markerPattern = new RegExp(`${begin}[\\s\\S]*?${end}`);
if (!markerPattern.test(cur)) throw new Error(`markers not found in ${startHere}`);
const next = cur.replace(markerPattern, block);
writeFileSync(startHere, next);
writeFileSync(siteStart, next);
