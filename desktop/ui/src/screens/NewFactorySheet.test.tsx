import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AGENT_REQUEST, NEW_FACTORY_STEPS, NewFactorySheet, copyText } from "./NewFactorySheet";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const trigger = (out: string, label: string) => [...out.matchAll(/<button[^>]*role="tab"[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b).includes(label))!;

test("opens on the agent tab, marked Recommended, with the skill command and the request (AC-1, AC-2, AC-3)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  const agent = trigger(out, "With your AI agent");
  expect(agent).toContain('aria-selected="true"');
  expect(agent).toContain('data-state="active"');
  expect(agent).toContain("Recommended");
  expect(trigger(out, "In a terminal")).toContain('aria-selected="false"');
  expect(out).toContain('aria-label="Setup method"');
  const t = text(out);
  expect(t).toContain("efk skills install");
  expect(t.split(AGENT_REQUEST).length - 1).toBe(1);
  expect(out.match(/>Copy command</g)?.length).toBe(1);
  expect(out.match(/>Copy request</g)?.length).toBe(1);
  expect(t).toContain("Approve its config from its Inbox.");
  expect(t).not.toContain("efk interview start");
});

test("copy status sits in the sticky footer, visible at any scroll (AC-7)", () => {
  const out = html(<NewFactorySheet onClose={() => undefined} />);
  expect(out).toMatch(/<footer[^>]*>\s*<p role="status"/);
});

test("the request keeps every approval with the human (AC-4)", () => {
  for (const s of ["efk skill", "one at a time", "never answer for me", "efk init", "efk daemon install", "Do not approve the config or run efk apply for me"]) {
    expect(AGENT_REQUEST).toContain(s);
  }
});

test("terminal tab: four CLI steps in order, each with a Copy command button (AC-5)", () => {
  const out = html(<NewFactorySheet defaultMode="cli" onClose={() => undefined} />);
  expect(trigger(out, "In a terminal")).toContain('aria-selected="true"');
  const cmds = ["efk interview start", "efk discover --json", "efk init", "efk daemon install"];
  expect(NEW_FACTORY_STEPS.map((s): string => s.command)).toEqual(cmds);
  const at = cmds.map((c) => out.indexOf(`>${c}<`));
  for (let i = 0; i < at.length; i++) expect(at[i]).toBeGreaterThan(i ? at[i - 1] : -1);
  expect(out.match(/>Copy command</g)?.length).toBe(4);
  expect(text(out)).toContain("Answer every interview question and decide every recommendation before efk init.");
  expect(text(out)).toContain("The factory appears here within 15 seconds.");
  expect(text(out)).not.toContain(AGENT_REQUEST);
});

test("copyText reports copied or failed (AC-7)", async () => {
  let got = "";
  expect(await copyText("x y", { writeText: async (s: string) => { got = s; } })).toBe("copied");
  expect(got).toBe("x y");
  expect(await copyText("x", undefined)).toBe("failed");
  expect(await copyText("x", { writeText: () => Promise.reject(new Error("denied")) })).toBe("failed");
});
