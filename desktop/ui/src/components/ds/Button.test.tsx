import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Button } from "./Button";
const V = ["primary", "secondary", "ghost", "danger"] as const;
test("variants and sizes map to token utilities, pill radius", () => {
  const cls = { primary: "bg-ink", secondary: "bg-card", ghost: "bg-transparent", danger: "bg-bad-ink" };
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
