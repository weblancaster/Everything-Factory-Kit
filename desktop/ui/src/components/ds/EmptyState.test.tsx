import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { EmptyState } from "./EmptyState";
test("empty is a status, error is an alert with bad ink", () => {
  const e = html(<EmptyState title="No data yet" description="d" />);
  expect(e).toContain('role="status"');
  expect(e).toContain("No data yet");
  const err = html(<EmptyState tone="error" title="Failed" action={<b>Retry</b>} />);
  expect(err).toContain('role="alert"');
  expect(err).toContain("text-bad-ink");
  expect(err).toContain("<b>Retry</b>");
});
