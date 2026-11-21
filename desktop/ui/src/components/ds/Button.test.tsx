import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Button } from "./Button";
const V = ["primary", "secondary", "ghost", "destructive", "destructive-outline"] as const;
test("variants and sizes map to token utilities, pill radius", () => {
  const cls = { primary: "bg-ink", secondary: "bg-card", ghost: "bg-transparent", destructive: "bg-bad-ink", "destructive-outline": "border-bad-ink" };
  for (const v of V) expect(html(<Button variant={v}>Go</Button>)).toContain(cls[v]);
  expect(html(<Button size="sm">Go</Button>)).toContain("h-8");
  expect(html(<Button>Go</Button>)).toContain("rounded-pill");
});
test("disabled sets disabled attribute", () => {
  expect(html(<Button disabled>Go</Button>)).toContain('disabled=""');
});
test("loading: aria-busy, aria-disabled, label kept, click ignored", () => {
  const out = html(<Button loading>View report</Button>);
  expect(out).toContain('aria-busy="true"');
  expect(out).toContain('aria-disabled="true"');
  expect(out).toContain("View report");
  let clicks = 0;
  const el = Button({ loading: true, onClick: () => clicks++, children: "x" });
  expect(el.props.onClick).toBeUndefined();
  const live = Button({ onClick: () => clicks++, children: "x" });
  live.props.onClick();
  expect(clicks).toBe(1);
});
test("data-variant reflects variant, defaults to secondary", () => {
  expect(html(<Button>Go</Button>)).toContain('data-variant="secondary"');
  for (const v of V) expect(html(<Button variant={v}>Go</Button>)).toContain(`data-variant="${v}"`);
});
test("destructive-outline is red text on transparent", () => {
  const out = html(<Button variant="destructive-outline">Go</Button>);
  for (const c of ["border-bad-ink", "bg-transparent", "text-bad-ink", "hover:bg-panel"]) expect(out).toContain(c);
});
test("every variant gets the shared focus ring, never outline-bad", () => {
  for (const v of V) {
    const out = html(<Button variant={v}>Go</Button>);
    for (const c of ["focus-visible:outline-solid", "focus-visible:outline-2", "focus-visible:outline-offset-2", "focus-visible:outline-focus"]) expect(out).toContain(c);
    expect(out).not.toContain("outline-bad");
  }
});
test("disabled keeps opacity-50", () => {
  expect(html(<Button disabled variant="destructive">Go</Button>)).toContain("disabled:opacity-50");
});
