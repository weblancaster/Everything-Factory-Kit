import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AGENT_REQUEST, NEW_FACTORY_STEPS, NewFactorySheet } from "./NewFactorySheet";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const trigger = (out: string, label: string) => [...out.matchAll(/<button[^>]*role="tab"[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b).includes(label))!;
/** The agent panel's markup: from its tabpanel to the (hidden) terminal tabpanel. */
const panel = (out: string) => out.slice(out.search(/<div[^>]*data-state="active"[^>]*role="tabpanel"[^>]*content-agent/), out.search(/<div[^>]*role="tabpanel"[^>]*content-cli/));

test("agent tab: just the prompt and one Copy button (AC-1)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  const agent = trigger(out, "With your AI agent");
  expect(agent).toContain('aria-selected="true"');
  expect(agent).toContain("Recommended");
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
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  expect(AGENT_REQUEST.toLowerCase()).not.toContain("antigravity");
  expect(text(out).toLowerCase()).not.toContain("antigravity");
  expect(text(out)).toContain("Claude Code, Codex, Hermes or Pi");
});
