import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { STAGES } from "@/setup";
import { AGENT_REQUEST, NEW_FACTORY_STEPS, NewFactorySheet } from "./NewFactorySheet";
import { SETUP_COPY } from "./setup/SetupWizard";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const bridge = { call: async () => ({}), pick: async () => null, onOpened: () => undefined };
const stages = (out: string) => [...out.matchAll(/data-stage="([A-Za-z]+)" data-state="([a-z]+)"/g)].map((m) => `${m[1]}:${m[2]}`);

test("New factory opens a centred modal dialog with the five-stage rail: no slide-over, no tabs (AC-1)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} setup={bridge} />);
  expect(out).toMatch(/^<dialog[^>]*data-wizard-modal=""/);
  expect(out).not.toContain("data-slideover");
  expect(out).not.toContain("data-sheet");
  expect(out).not.toContain('role="tab');
  expect(out).not.toContain("Setup method");
  expect(text(out.match(/<header[\s\S]*?<\/header>/)![0])).toContain(SETUP_COPY.modalTitle);
  // The rail lists exactly the five stages in order, the first one current; no "Step n of 4" caption is left.
  expect(stages(out)).toEqual(STAGES.map((s, i) => `${s}:${i === 0 ? "current" : "upcoming"}`));
  expect(out).toContain('aria-label="Setup steps"');
  expect(out).not.toContain("data-setup-caption");
  expect(text(out)).not.toContain("Step 1 of 4");
  // The wizard is the dialog's body.
  expect(out).toMatch(/data-wizard-body[^>]*>\s*<div data-setup-wizard/);
  expect(out).toContain('data-setup-step="pick"');
});

test("the Folder stage keeps the agent and terminal paths one click away (AC-3)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} setup={bridge} />);
  expect(text(out)).toContain(SETUP_COPY.otherWays);
  expect(out).toContain('aria-expanded="false"');
  expect(text(out)).not.toContain(AGENT_REQUEST);
  expect(NEW_FACTORY_STEPS.map((s): string => s.command)).toEqual(["efk interview start", "efk discover --json", "efk init", "efk daemon install"]);
});

test("in a browser (no setup bridge) the modal says setup needs the desktop app and offers the other ways, with no stage rail (AC-1, D14)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  expect(out).toMatch(/^<dialog[^>]*data-wizard-modal=""/);
  expect(text(out)).toContain(SETUP_COPY.browserOnly);
  expect(text(out)).toContain(SETUP_COPY.otherWays);
  expect(out).not.toContain("data-setup-step");
  expect(out).not.toContain("data-stage=");
  expect(out).not.toContain('aria-label="Setup steps"');
  expect(out).not.toContain("data-slideover");
});

test("the prompt is self-contained and keeps approvals human, and NewFactorySheet still exports it (AC-2)", () => {
  for (const s of ["efk skills install", "efk skills install --harness <your id>", "claude-code, codex, hermes or pi", "efk skills list", "dir of your harness", "efk/SKILL.md", "one at a time", "never answer for me", "efk init", "efk daemon install", "Do not approve the config or run efk apply for me"]) {
    expect(AGENT_REQUEST).toContain(s);
  }
});

test("the wizard breaks a long unbroken line instead of scrolling the window sideways (a run.log path in the failure line)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} setup={bridge} />);
  expect(out).toMatch(/<div data-setup-wizard[^>]*class="[^"]*\bbreak-words\b/);
});

test("from a pack: the modal subtitle reads Starting from: <name> and the wizard starts at the folder pick (AC-15)", () => {
  const out = html(<NewFactorySheet pack={{ id: "weekly-newsletter", name: "Weekly newsletter" }} setup={bridge} onClose={() => undefined} />);
  expect(text(out.match(/<header[\s\S]*?<\/header>/)![0])).toContain("Starting from: Weekly newsletter");
  expect(out).not.toContain("data-setup-pack");
  expect(out).toContain('data-setup-step="pick"');
  // Without a pack there is no such line.
  expect(text(html(<NewFactorySheet setup={bridge} onClose={() => undefined} />))).not.toContain("Starting from");
});
