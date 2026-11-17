import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppView, runtimeLabel } from "./App";

test("renders the EFK Desktop heading", () => {
  const html = renderToStaticMarkup(<AppView runtime={{ kind: "browser" }} />);
  expect(html).toMatch(/<h1 class="[^"]*text-display[^"]*">EFK Desktop<\/h1>/);
  expect(html).toContain("text-ink-2");
  expect(html).toContain("Browser preview");
});

test("runtime label covers every state", () => {
  expect(runtimeLabel(null)).toBe("Starting…");
  expect(runtimeLabel({ kind: "browser" })).toBe("Browser preview");
  expect(runtimeLabel({ kind: "tauri", version: "0.1.0" })).toBe("Desktop app v0.1.0");
});
