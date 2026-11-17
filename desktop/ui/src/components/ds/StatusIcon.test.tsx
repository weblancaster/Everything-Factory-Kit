import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { StatusIcon } from "./StatusIcon";
import { STATUSES, STATUS_LABEL, STATUS_INK } from "./status";
test("every status renders hidden text and its ink (never colour-only)", () => {
  for (const s of STATUSES) {
    const out = html(<StatusIcon status={s} />);
    expect(out).toContain(`<span class="sr-only">${STATUS_LABEL[s]}</span>`);
    expect(out).toContain(STATUS_INK[s]);
  }
  expect(html(<StatusIcon status="ok" label="Gate passed" />)).toContain(">Gate passed<");
});
