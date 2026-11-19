import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { ListRow } from "./ListRow";
import { LONG } from "../../gallery/fixtures";
test("slots render", () => {
  const out = html(<ListRow title="T" subtitle="S" media={<i>m</i>} trailing={<b>t</b>} />);
  expect(out).toMatch(/^<li/);
  for (const s of [">T<", ">S<", "<i>m</i>", "<b>t</b>"]) expect(out).toContain(s);
});
test("overflow: title and subtitle ellipsis + title attr", () => {
  const out = html(<ListRow title={LONG} subtitle={LONG} />);
  expect(out.match(new RegExp(`title="${LONG}" class="truncate`, "g"))?.length).toBe(2);
});
test("onClick: media + text in one button, trailing outside it", () => {
  const out = html(<ListRow title="T" subtitle="S" onClick={() => {}} trailing={<b>t</b>} />);
  expect(out).toMatch(/<button type="button" data-row-button[^>]*>[\s\S]*>T<[\s\S]*<\/button><span[^>]*><b>t<\/b>/);
  expect(html(<ListRow title="T" />)).not.toContain("<button");
});
test("current marks the row (selected decision)", () => {
  const on = html(<ListRow title="T" current />);
  expect(on).toMatch(/^<li aria-current="true"[^>]*ring-1 ring-line-strong/);
  expect(html(<ListRow title="T" />)).not.toContain("aria-current");
});
