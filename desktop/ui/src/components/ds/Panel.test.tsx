import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Panel } from "./Panel";
import { LONG } from "../../gallery/fixtures";
test("surfaces, title, subtitle, badge, actions", () => {
  const out = html(<Panel title="Recent tasks" subtitle="sub" badge={<i>32</i>} actions={<b>act</b>}>body</Panel>);
  for (const s of ["bg-card", "Recent tasks", "sub", "<i>32</i>", "<b>act</b>", "body", 'aria-label="Recent tasks"']) expect(out).toContain(s);
  expect(html(<Panel surface="glass" />)).toContain("glass");
  expect(html(<Panel surface="panel" />)).toContain("bg-panel");
});
test("overflow: title/subtitle one line with title attr", () => {
  const out = html(<Panel title={LONG} subtitle={LONG} />);
  expect(out.match(new RegExp(`title="${LONG}" class="[^"]*truncate`, "g"))?.length).toBe(2);
});
