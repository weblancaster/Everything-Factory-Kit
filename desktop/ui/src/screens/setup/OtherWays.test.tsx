import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AGENT_REQUEST, NEW_FACTORY_STEPS, OtherWays } from "./OtherWays";
import { SETUP_COPY } from "./SetupWizard";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");

test("OtherWays: one collapsed link; the agent and terminal text only once it is open (AC-3, D14)", () => {
  const closed = html(<OtherWays />);
  expect(text(closed)).toContain(SETUP_COPY.otherWays);
  expect(closed).toContain('aria-expanded="false"');
  expect(closed.match(/<button/g)?.length).toBe(1);
  expect(text(closed)).not.toContain(AGENT_REQUEST);
  expect(closed).not.toContain("<code");
});

test("OtherWays: the trigger reads as one left-aligned link, not a full-width button", () => {
  const trigger = html(<OtherWays />).match(/<button[^>]*>/)![0];
  expect(trigger).toMatch(/class="[^"]*\bself-start\b/);
  expect(trigger).toMatch(/class="[^"]*(?:^|\s)-ml-3\b/); // its px-3 would otherwise indent the text from the line above
  expect(trigger).toMatch(/class="[^"]*\bunderline\b/);
  expect(trigger).toMatch(/class="[^"]*\bunderline-offset-4\b/);
});

test("OtherWays: open, the agent request appears once with one Copy, then the four commands in order, each with a Copy (AC-3)", () => {
  const out = html(<OtherWays defaultOpen />);
  expect(out).toContain('aria-expanded="true"');
  expect(text(out).split(AGENT_REQUEST).length - 1).toBe(1);
  expect(text(out)).toContain("Paste this into your AI agent");
  expect(text(out)).toContain("Approve its config from its Inbox.");
  const cmds = ["efk interview start", "efk discover --json", "efk init", "efk daemon install"];
  expect(NEW_FACTORY_STEPS.map((s): string => s.command)).toEqual(cmds);
  const at = cmds.map((c) => out.indexOf(`>${c}<`));
  for (let i = 0; i < at.length; i++) expect(at[i]).toBeGreaterThan(i ? at[i - 1] : -1);
  expect(out.match(/<span class="sr-only"> request<\/span>/g)?.length).toBe(1);
  expect(out.match(/<span class="sr-only"> command<\/span>/g)?.length).toBe(4);
  expect(out.match(/>Copy</g)?.length).toBe(5);
  expect(out.indexOf(AGENT_REQUEST.slice(0, 40))).toBeLessThan(out.indexOf(">efk interview start<"));
});

test("AGENT_REQUEST: names only agents EFK can install the skill into, so no Antigravity (no skills dir)", () => {
  expect(AGENT_REQUEST.toLowerCase()).not.toContain("antigravity");
  expect(text(html(<OtherWays defaultOpen />)).toLowerCase()).not.toContain("antigravity");
  expect(text(html(<OtherWays defaultOpen />))).toContain("Claude Code, Codex, Hermes or Pi");
});
