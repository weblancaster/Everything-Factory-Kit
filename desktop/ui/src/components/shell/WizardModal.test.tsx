import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { WizardModal } from "./WizardModal";

test("WizardModal: a centred native dialog with a header, a rail and a scrolling body (AC-1)", () => {
  const out = html(<WizardModal title="New factory" subtitle="· shop" rail={<p>rail</p>} onClose={() => undefined}><p>body</p></WizardModal>);
  expect(out).toMatch(/^<dialog[^>]*data-wizard-modal=""/);
  expect(out).toContain('aria-labelledby="wizard-title"');
  expect(out).toContain('<h2 id="wizard-title"');
  expect(out).toContain('aria-label="Setup steps"');
  expect(out).toContain("data-wizard-body");
  expect(out).toContain('aria-label="Close"');
  for (const cls of ["fixed", "inset-6", "m-auto", "max-w-6xl", "rounded-md", "bg-card"]) expect(out.match(/^<dialog[^>]*>/)![0]).toMatch(new RegExp(`class="[^"]*\\b${cls}\\b`));
  expect(out).not.toContain("data-slideover");
});
