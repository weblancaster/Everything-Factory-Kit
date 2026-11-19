import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { IconButton } from "./IconButton";
test("label is the accessible name", () => {
  const out = html(<IconButton label="Flag" icon={<b />} />);
  expect(out).toContain('aria-label="Flag"');
  expect(out).not.toContain("data-indicator");
});
test("indicator renders dot plus hidden text", () => {
  const out = html(<IconButton label="Notifications" icon={<b />} indicator />);
  expect(out).toContain("data-indicator");
  expect(out).toContain("bg-bad");
  expect(out).toContain('<span class="sr-only">new</span>');
  expect(html(<IconButton label="Inbox" icon={<b />} indicator="3 unread" />)).toContain(">3 unread<");
});
test("label is required by type", () => {
  // @ts-expect-error label missing
  const el = <IconButton icon={<b />} />;
  expect(el).toBeTruthy();
});
test("AC-6: focus ring classes, no outline-none", () => {
  const out = html(<IconButton label="x" icon={<b />} />);
  expect(out).not.toContain("outline-none");
  for (const c of ["focus-visible:outline-solid", "focus-visible:outline-2", "focus-visible:outline-focus"]) expect(out).toContain(c);
});
