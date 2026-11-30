import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import type { Pack } from "@/market";
import { PackContent } from "./PackContent";

const FULL: Pack = {
  schema: 2, id: "weekly-newsletter", name: "Weekly newsletter", summary: "s", author: { kind: "github", value: "alice" },
  goals: ["Send one newsletter every week", "Keep the tone friendly"],
  never_without_me: ["send anything to subscribers"],
  constraints: ["No more than 500 words"],
  workflows: [{
    id: "newsletter", name: "Newsletter", trigger: "Every Monday", schedule: "0 9 * * 1",
    steps: [
      { do: "Collect last week's links", inputs: ["a.md", "b.md"], outputs: ["links.md"], human_decides: false },
      { do: "Draft it", tool: "gh" },
      { do: "I approve and send it", human_decides: true },
    ],
    checked_by: "editor", done_when: "A draft is ready", ships_to: "the email tool",
  }],
};
const BARE: Pack = {
  schema: 2, id: "bare", name: "Bare", summary: "s", goals: ["g"],
  workflows: [{ id: "w", name: "W", trigger: "on request", steps: [{ do: "do it" }], done_when: "done" }],
};

test("every optional field a pack can carry is on screen (AC-14)", () => {
  const out = html(<PackContent pack={FULL} />);
  for (const s of ["Needs: a.md, b.md", "Makes: links.md", "Tool: gh", "You decide", "EFK does it", "Checked by: editor", "Ships to: the email tool", "Runs: 0 9 * * 1", "Starts: Every Monday", "Done when: A draft is ready"]) {
    expect(out).toContain(s);
  }
  for (const h of ["Goals", "Never without asking", "Constraints", "Workflows"]) expect(out).toContain(`>${h}<`);
  expect(out.match(/<li/g)?.length).toBe(2 + 1 + 1 + 3);
  expect(out).toContain("Send one newsletter every week");
});

test("a pack with no optional fields renders none of the labels and no Constraints heading", () => {
  const out = html(<PackContent pack={BARE} />);
  for (const l of ["Needs:", "Makes:", "Tool:", "Checked by:", "Ships to:", "Runs:", "You decide", "EFK does it", "Constraints", "Never without asking"]) expect(out).not.toContain(l);
  expect(out).toContain("Starts: on request");
  expect(out).toContain("Done when: done");
});

test("pack text is escaped, never markup", () => {
  const out = html(<PackContent pack={{ ...BARE, goals: ["<img src=x onerror=alert(1)>"] }} />);
  expect(out).not.toContain("<img");
  expect(out).toContain("&lt;img");
});
