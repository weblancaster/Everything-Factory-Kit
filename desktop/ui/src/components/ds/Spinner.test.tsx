import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Spinner } from "./Spinner";
test("spinner is a labelled status with reduced-motion pulse", () => {
  const out = html(<Spinner label="Syncing" />);
  expect(out).toContain('role="status"');
  expect(out).toContain('<span class="sr-only">Syncing</span>');
  expect(out).toMatch(/animate-spin motion-reduce:animate-pulse/);
  expect(out).toContain('aria-hidden="true"');
  expect(html(<Spinner size="sm" />)).toContain("size-3.5");
});
import { readFileSync } from "node:fs";
import { join } from "node:path";
test("skeleton keyframes animate opacity only (B-AC6)", () => {
  const css = readFileSync(join(import.meta.dir, "../../styles.css"), "utf8");
  const kf = css.match(/@keyframes skeleton-pulse\s*\{([\s\S]*?)\n\}/)![1];
  const props = [...kf.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  expect(new Set(props)).toEqual(new Set(["opacity"]));
});
