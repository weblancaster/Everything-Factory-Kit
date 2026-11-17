import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Stack } from "./Stack";
test("direction, gap and alignment map to utilities", () => {
  expect(html(<Stack>a</Stack>)).toMatch(/flex-col[^"]*gap-3/);
  const row = html(<Stack direction="row" gap={5} align="center" justify="between" wrap as="ul">a</Stack>);
  expect(row).toMatch(/^<ul/);
  for (const c of ["flex-row", "gap-6", "items-center", "justify-between", "flex-wrap"]) expect(row).toContain(c);
});
