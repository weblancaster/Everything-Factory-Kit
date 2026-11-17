import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Text } from "./Text";
import { LONG } from "../../gallery/fixtures";

test("roles map to tags and token classes", () => {
  expect(html(<Text role="display">Hi</Text>)).toMatch(/^<h1 class="[^"]*text-display/);
  expect(html(<Text role="caption" tone="muted">x</Text>)).toMatch(/^<span class="[^"]*text-caption[^"]*text-ink-2/);
  expect(html(<Text>x</Text>)).toMatch(/^<p class="[^"]*text-body/);
  expect(html(<Text as="div" mono>x</Text>)).toMatch(/^<div class="[^"]*font-mono/);
});
test("overflow: 120-char fixture gets truncate + title", () => {
  expect(LONG.length).toBe(120);
  const out = html(<Text truncate>{LONG}</Text>);
  expect(out).toContain("truncate");
  expect(out).toContain(`title="${LONG}"`);
});
