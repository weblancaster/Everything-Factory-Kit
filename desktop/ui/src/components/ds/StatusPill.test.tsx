import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { StatusPill } from "./StatusPill";
import { STATUSES, STATUS_LABEL, STATUS_FILL } from "./status";
test("every status shows visible text on its fill", () => {
  for (const s of STATUSES) {
    const out = html(<StatusPill status={s} />);
    expect(out).toContain(`<span>${STATUS_LABEL[s]}</span>`);
    expect(out).toContain(STATUS_FILL[s]);
  }
  expect(html(<StatusPill status="running" label="Scanning" />)).toMatch(/motion-reduce:animate-pulse[\s\S]*<span>Scanning<\/span>/);
});
