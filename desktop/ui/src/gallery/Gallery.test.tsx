import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Gallery } from "./Gallery";
import { GALLERY } from "./manifest";
import { routeFor } from "../App";
test("rendered entry count === GALLERY.length (B-AC5), ids unique", () => {
  const out = html(<Gallery />);
  expect(out.match(/data-gallery-entry=/g)?.length).toBe(GALLERY.length);
  expect(new Set(GALLERY.map((e) => e.id)).size).toBe(GALLERY.length);
});
test("Button covers 4 variants × 2 sizes × 3 states = 24 (B-AC4)", () => {
  const b = GALLERY.filter((e) => e.component === "Button");
  expect(b.length).toBe(24);
  expect(new Set(b.map((e) => e.state))).toEqual(new Set(["default", "disabled", "loading"]));
});
test("every primitive appears; states cover overflow/empty/error/loading/disabled", () => {
  const comps = new Set(GALLERY.map((e) => e.component));
  for (const c of ["Text", "Stack", "Spinner", "StatusIcon", "Button", "IconButton", "Badge", "StatusPill", "Metric", "Panel", "ListRow", "EmptyState", "MetricChart", "StageRow", "FactoryRow", "FactorySwitcher"]) expect(comps).toContain(c);
  expect(new Set(GALLERY.map((e) => e.state))).toEqual(new Set(["default", "disabled", "loading", "empty", "error", "overflow"]));
});
test("#gallery route", () => {
  expect(routeFor("#gallery")).toBe("gallery");
  expect(routeFor("")).toBe("home");
});
