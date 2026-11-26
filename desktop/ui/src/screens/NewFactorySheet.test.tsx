import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { NEW_FACTORY_STEPS, NewFactorySheet } from "./NewFactorySheet";

test("sheet lists the four CLI steps in order, each with a Copy button (AC-2)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  const cmds = ["efk interview start", "efk discover --json", "efk init", "efk daemon install"];
  expect(NEW_FACTORY_STEPS.map((s): string => s.command)).toEqual(cmds);
  const at = cmds.map((c) => out.indexOf(`>${c}<`));
  for (let i = 0; i < at.length; i++) expect(at[i]).toBeGreaterThan(i ? at[i - 1] : -1);
  expect(out.match(/>Copy</g)?.length).toBe(4);
  expect(out).toContain("New factory");
  expect(out).toContain("The factory appears here within 15 seconds.");
});
