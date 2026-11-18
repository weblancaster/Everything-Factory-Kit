import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { StageRow } from "./StageRow";

const items = [
  { id: "self.t1", kind: "task", title: "First" },
  { id: "self.t2", kind: "task", title: "Second" },
  { id: "self.t3", kind: "task", title: "Third" },
];

test("count, two chips, +N more from count (not items length)", () => {
  const out = html(<StageRow id="queued" label="Queued" sublabel="approved, waiting" count={6} items={items} />);
  expect(out).toMatch(/data-count[^>]*>6</);
  expect(out.match(/data-chip/g)?.length).toBe(2);
  expect(out).toContain("+4 more");
  expect(out).not.toContain("Third");
});

test("static without onSelect (P2c hook point); button named '{label}, {count} items' with it", () => {
  const s = html(<StageRow id="queued" label="Queued" sublabel="x" count={6} items={items} />);
  expect(s).not.toContain("<button");
  expect(s).toContain('aria-label="Queued, 6 items"');
  const b = html(<StageRow id="queued" label="Queued" sublabel="x" count={6} items={items} onSelect={() => {}} />);
  expect(b).toMatch(/<button type="button" aria-label="Queued, 6 items"/);
});

test("count 0 shows 'No items'; huge counts grouped", () => {
  expect(html(<StageRow id="blocked" label="Passed" sublabel="x" count={0} items={[]} />)).toContain("No items");
  const big = html(<StageRow id="queued" label="Queued" sublabel="x" count={1234567} items={items} />);
  expect(big).toContain("1,234,567");
  expect(big).toContain("+1,234,565 more");
});

test("spinner only on running lanes with items", () => {
  expect(html(<StageRow id="building" label="Building" sublabel="x" tone="running" count={3} items={items} />)).toContain("animate-spin");
  expect(html(<StageRow id="building" label="Building" sublabel="x" tone="running" count={0} items={[]} />)).not.toContain("animate-spin");
  expect(html(<StageRow id="queued" label="Queued" sublabel="x" count={3} items={items} />)).not.toContain("animate-spin");
});

test("plan chips show kind; long titles truncate with title attr", () => {
  const t = "日本語 🚀 ".repeat(30);
  const out = html(<StageRow id="planning" label="Planning" sublabel="x" count={1} items={[{ id: "p1", kind: "plan", title: t }]} />);
  expect(out).toContain(">plan<");
  expect(out).toContain(`title="${t}"`);
  expect(out).toContain("truncate");
});
