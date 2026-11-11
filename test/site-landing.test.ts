import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE = join(import.meta.dir, "..", "site");
const html = readFileSync(join(SITE, "index.html"), "utf8");
const css = readFileSync(join(SITE, "styles.css"), "utf8");
const body = html.slice(html.indexOf("<body"));
const text = body.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");

describe("synthwave landing", () => {
  test("sections in order", () => {
    const ids = ["problem", "line", "features", "decisions", "uses", "finale"];
    const pos = ids.map((id) => body.indexOf(`id="${id}"`));
    expect(pos.every((p) => p > 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  test("feature + decision counts", () => {
    const tiles = body.match(/<li class="feat[^"]*">[\s\S]*?<h3>[^<]+<\/h3>\s*<p>[^<]+<\/p>/g) ?? [];
    expect(tiles.length).toBe(9);
    const rows = body.match(/<dt>[^<]+<\/dt>\s*<dd>[^<]+<\/dd>/g) ?? [];
    expect(rows.length).toBe(7);
  });
});
