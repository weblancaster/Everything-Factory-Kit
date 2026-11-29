import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AGENT_REQUEST, NEW_FACTORY_STEPS, NewFactorySheet } from "./NewFactorySheet";
import { SETUP_COPY } from "./setup/SetupWizard";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const trigger = (out: string, label: string) => [...out.matchAll(/<button[^>]*role="tab"[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b).includes(label))!;
/** The agent panel's markup: from its tabpanel to the (hidden) terminal tabpanel. */
const panel = (out: string) => out.slice(out.search(/<div[^>]*data-state="active"[^>]*role="tabpanel"[^>]*content-agent/), out.search(/<div[^>]*role="tabpanel"[^>]*content-cli/));

test("agent tab: just the prompt and one Copy button (AC-1)", () => {
  const out = html(<NewFactorySheet defaultMode="agent" onClose={() => undefined} />);
  const agent = trigger(out, "With your AI agent");
  expect(agent).toContain('aria-selected="true"');
  expect(agent).not.toContain("Recommended");
  const p = panel(out);
  expect(p).not.toContain("<ol");
  expect(p).not.toContain("<code");
  expect(p.match(/>Copy</g)?.length).toBe(1);
  expect(p).toContain('<span class="sr-only"> request</span>');
  const t = text(p);
  expect(t.split(AGENT_REQUEST).length - 1).toBe(1);
  expect(t).toContain("Paste this into your AI agent");
  expect(t).toContain("Approve its config from its Inbox.");
  expect(out).not.toContain("<footer");
});

test("the prompt is self-contained and keeps approvals human (AC-2)", () => {
  for (const s of ["efk skills install", "efk skills install --harness <your id>", "claude-code, codex, hermes or pi", "efk skills list", "dir of your harness", "efk/SKILL.md", "one at a time", "never answer for me", "efk init", "efk daemon install", "Do not approve the config or run efk apply for me"]) {
    expect(AGENT_REQUEST).toContain(s);
  }
});

test("terminal tab: four CLI steps in order, each with a Copy button (AC-7)", () => {
  const out = html(<NewFactorySheet defaultMode="cli" onClose={() => undefined} />);
  expect(trigger(out, "In a terminal")).toContain('aria-selected="true"');
  const cmds = ["efk interview start", "efk discover --json", "efk init", "efk daemon install"];
  expect(NEW_FACTORY_STEPS.map((s): string => s.command)).toEqual(cmds);
  const at = cmds.map((c) => out.indexOf(`>${c}<`));
  for (let i = 0; i < at.length; i++) expect(at[i]).toBeGreaterThan(i ? at[i - 1] : -1);
  expect(out.match(/>Copy</g)?.length).toBe(4);
  expect(out.match(/<span class="sr-only"> command<\/span>/g)?.length).toBe(4);
  expect(text(out)).not.toContain(AGENT_REQUEST);
});

test("names only agents EFK can install the skill into: no Antigravity (no skills dir)", () => {
  const out = html(<NewFactorySheet defaultMode="agent" onClose={() => undefined} />);
  expect(AGENT_REQUEST.toLowerCase()).not.toContain("antigravity");
  expect(text(out).toLowerCase()).not.toContain("antigravity");
  expect(text(out)).toContain("Claude Code, Codex, Hermes or Pi");
});

test("app tab is first and default (AC-12)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  const tabs = [...out.matchAll(/<button[^>]*role="tab"[\s\S]*?<\/button>/g)].map((m) => m[0]);
  expect(tabs).toHaveLength(3);
  expect(text(tabs[0])).toContain("In this app");
  expect(tabs[0]).toContain('aria-selected="true"');
  expect(text(tabs[1])).toContain("With your AI agent");
  expect(tabs[1]).toContain('aria-selected="false"');
  expect(text(tabs[2])).toContain("In a terminal");
  expect(tabs[2]).toContain('aria-selected="false"');
  expect(out).not.toContain("Recommended");
  // No setup prop (a browser): the tab says so and offers nothing to run (AC-20).
  const app = out.slice(out.search(/<div[^>]*role="tabpanel"[^>]*content-app/), out.indexOf("</div>", out.search(/<div[^>]*role="tabpanel"[^>]*content-app/)));
  expect(text(app)).toContain(SETUP_COPY.browserOnly);
  expect(app).not.toContain("<button");
  expect(out).not.toContain("data-setup-step");
});

test("the tab row carries no badge and the subtitle names all three ways (AC-12)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  const list = out.slice(out.indexOf('role="tablist"'), out.indexOf("</div>", out.indexOf('role="tablist"')));
  expect(list).not.toContain("data-tone");
  expect(list).not.toContain("<span");
  expect(text(out)).toContain("Set it up here, with your AI agent, or in a terminal.");
  expect(text(out)).not.toContain("Let your AI agent set it up, or run the steps yourself in a terminal.");
});

test("app tab with a bridge mounts the wizard at step 1 and not the browser-only line (AC-12, AC-20)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} setup={{ call: async () => ({}), pick: async () => null, onOpened: () => undefined }} />);
  expect(out).toContain('data-setup-step="pick"');
  expect(text(out)).toContain("Step 1 of 4 · Folder");
  expect(text(out)).not.toContain(SETUP_COPY.browserOnly);
  expect([...out.matchAll(/<button[^>]*role="tab"[\s\S]*?<\/button>/g)][0][0]).toContain('aria-selected="true"');
});

test("the wizard breaks a long unbroken line instead of scrolling the sheet sideways (a run.log path in the failure line)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} setup={{ call: async () => ({}), pick: async () => null, onOpened: () => undefined }} />);
  expect(out).toMatch(/<div data-setup-wizard[^>]*class="[^"]*\bbreak-words\b/);
});

test("the agent and terminal tabs are unchanged by the app tab (AC-12)", () => {
  const agent = html(<NewFactorySheet defaultMode="agent" onClose={() => undefined} />);
  expect(text(panel(agent)).split(AGENT_REQUEST).length - 1).toBe(1);
  const cli = html(<NewFactorySheet defaultMode="cli" onClose={() => undefined} />);
  expect(cli.match(/>Copy</g)?.length).toBe(4);
  expect(text(cli)).not.toContain("data-setup-step");
});

test("from a pack: the subtitle names the pack and the app tab is open (AC-15)", () => {
  const out = html(<NewFactorySheet pack={{ id: "weekly-newsletter", name: "Weekly newsletter" }} onClose={() => undefined} />);
  expect(text(out)).toContain("Start from the pack “Weekly newsletter”: pick an empty folder.");
  expect(trigger(out, "In this app")).toContain('aria-selected="true"');
  expect(text(html(<NewFactorySheet onClose={() => undefined} />))).toContain("Set it up here, with your AI agent, or in a terminal.");
});

test("from a pack, even a default of agent opens the app tab", () => {
  const out = html(<NewFactorySheet defaultMode="agent" pack={{ id: "ab", name: "A" }} onClose={() => undefined} />);
  expect(trigger(out, "In this app")).toContain('aria-selected="true"');
});
