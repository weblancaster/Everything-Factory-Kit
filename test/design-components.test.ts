import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("AC-12: design/index.html lists all required components", () => {
  const html = readFileSync(join(import.meta.dir, "..", "design", "index.html"), "utf8").toLowerCase();
  const required = [
    "button",
    "panel",
    "status pill",
    "code block + copy",
    "stepper",
    "empty state",
    "error banner",
    "spinner",
    "focus ring",
  ];

  for (const name of required) {
    expect(html).toContain(name);
  }
});
