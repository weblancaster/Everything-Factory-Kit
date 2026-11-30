import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Stepper } from "./Stepper";

test("Stepper: five stages; earlier ones done, the current one aria-current=step (AC-1, AC-16)", () => {
  const out = html(<Stepper current="Workflows" />);
  expect([...out.matchAll(/data-stage="([A-Za-z]+)" data-state="([a-z]+)"/g)].map((m) => `${m[1]}:${m[2]}`))
    .toEqual(["Folder:done", "About:done", "Workflows:current", "Tools:upcoming", "Create:upcoming"]);
  expect(out.match(/aria-current="step"/g)?.length).toBe(1);
  expect(out).toContain("(done)");
});
