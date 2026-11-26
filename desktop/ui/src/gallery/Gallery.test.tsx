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
test("Button covers 5 variants × 2 sizes × 3 states = 30 (B-AC4)", () => {
  const b = GALLERY.filter((e) => e.component === "Button");
  expect(b.length).toBe(30);
  expect(new Set(b.map((e) => e.state))).toEqual(new Set(["default", "disabled", "loading"]));
});
test("every primitive appears; states cover overflow/empty/error/loading/disabled", () => {
  const comps = new Set(GALLERY.map((e) => e.component));
  for (const c of ["Text", "Stack", "Spinner", "StatusIcon", "Button", "IconButton", "Badge", "StatusPill", "Metric", "Panel", "ListRow", "EmptyState", "MetricChart", "StageRow", "FactoryRow", "FactorySwitcher", "BrandMark", "CopyButton"]) expect(comps).toContain(c);
  expect(new Set(GALLERY.map((e) => e.state))).toEqual(new Set(["default", "disabled", "loading", "empty", "error", "overflow"]));
});
test("AC-10: every ui/* primitive appears in default, disabled and invalid states", () => {
  const states = (c: string) => new Set(GALLERY.filter((e) => e.component === c).map((e) => e.state));
  for (const c of ["Input", "Textarea", "NativeSelect", "Checkbox"]) {
    expect(states(c)).toEqual(new Set(["default", "disabled", "error"]));
    const inv = GALLERY.find((e) => e.component === c && e.state === "error");
    expect(html(<>{inv?.render()}</>)).toContain('aria-invalid="true"');
    const dis = GALLERY.find((e) => e.component === c && e.state === "disabled");
    expect(html(<>{dis?.render()}</>)).toContain("disabled");
  }
  for (const c of ["ToggleGroup", "Tabs", "Popover"]) expect(states(c)).toEqual(new Set(["default", "disabled"]));
  expect(states("Table")).toEqual(new Set(["default", "empty"]));
  expect(GALLERY.some((e) => e.component === "Label")).toBe(false);
});
test("#gallery route", () => {
  expect(routeFor("#gallery")).toBe("gallery");
  expect(routeFor("")).toBe("home");
});
