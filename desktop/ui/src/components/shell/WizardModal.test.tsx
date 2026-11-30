import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { reopenIfClosed, WizardModal } from "./WizardModal";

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

test("WizardModal: the subtitle sits in a div, so it can hold a block such as the folder line (T1.8)", () => {
  const out = html(<WizardModal title="New factory" subtitle={<div data-line="folder">line</div>} onClose={() => undefined}><p>body</p></WizardModal>);
  expect(out).toContain('<div class="min-w-0 flex-1 text-label text-ink-2"><div data-line="folder">line</div></div>');
  expect(out).not.toContain("<p class=\"min-w-0");
  // No subtitle: a spacer keeps Close at the right.
  expect(html(<WizardModal title="New factory" onClose={() => undefined}><p>body</p></WizardModal>)).toContain('<span class="flex-1"></span>');
});

test("reopenIfClosed: a dialog the browser closed on its own (a second Escape with no click between) is reopened modal and the caller asked again (AC-16b, D4b)", () => {
  const calls: string[] = [];
  const dialog = { isConnected: true, open: false, showModal() { calls.push("showModal"); this.open = true; } };
  expect(reopenIfClosed(dialog, false)).toBe(true);
  expect(calls).toEqual(["showModal"]);
  expect(dialog.open).toBe(true);
  // Already open (a StrictMode effect re-run closed and reopened it before the close event arrived): nothing to do.
  expect(reopenIfClosed(dialog, false)).toBe(false);
  expect(calls).toEqual(["showModal"]);
});

test("reopenIfClosed: leaves it closed when the wizard itself is leaving, when it is detached, or when there is no dialog", () => {
  const calls: string[] = [];
  const closed = (isConnected: boolean) => ({ isConnected, open: false, showModal() { calls.push("showModal"); } });
  expect(reopenIfClosed(closed(true), true)).toBe(false); // restoreFocus closes the dialog on unmount
  expect(reopenIfClosed(closed(false), false)).toBe(false); // showModal throws on a detached dialog
  expect(reopenIfClosed(null, false)).toBe(false);
  expect(calls).toEqual([]);
});

test("WizardModal: display is set only while the dialog is open, so a closed dialog stays hidden (AC-16b)", () => {
  // A bare `flex` overrides the browser's `dialog:not([open]) { display: none }`: a dialog the browser closed would stay on screen, not modal.
  const cls = html(<WizardModal title="New factory" onClose={() => undefined}><p>body</p></WizardModal>).match(/^<dialog[^>]*class="([^"]*)"/)![1].split(" ");
  expect(cls).toContain("open:flex");
  expect(cls).not.toContain("flex");
  expect(cls).toContain("flex-col");
});
