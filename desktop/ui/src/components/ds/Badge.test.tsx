import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Badge } from "./Badge";
import { STATUSES } from "./status";
import { LONG } from "../../gallery/fixtures";
test("tones map to fill + ink; status badges render text", () => {
  expect(html(<Badge tone="accent">x</Badge>)).toContain("bg-accent-fill text-accent-ink");
  for (const s of STATUSES) {
    const out = html(<Badge tone={s} dot>{s}</Badge>);
    expect(out).toContain(`>${s}<`);
    expect(out).toContain('aria-hidden="true"');
  }
  expect(html(<Badge tone="ok"><b /></Badge>)).toContain('<span class="sr-only">Passed</span>');
});
test("overflow: 24ch cap, ellipsis and title", () => {
  const out = html(<Badge>{LONG}</Badge>);
  expect(out).toContain("max-w-[24ch]");
  expect(out).toContain("truncate");
  expect(out).toContain(`title="${LONG}"`);
});
