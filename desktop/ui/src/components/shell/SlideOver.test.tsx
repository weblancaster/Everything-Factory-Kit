import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { restoreFocus, SlideOver, slideOverHandlers } from "./SlideOver";

const out = html(<SlideOver title="Task x" subtitle={<span>sub</span>} footer={<button type="button">Go</button>} onClose={() => {}}><p>body</p></SlideOver>);
test("AC-12: SlideOver SSR markup: one dialog, 480px, labelled, Close, own scroll", () => {
  expect(out.match(/<dialog/g)?.length).toBe(1);
  expect(out).toMatch(/<dialog[^>]*data-sheet=""[^>]*data-slideover=""/);
  expect(out).toMatch(/<dialog[^>]*role="dialog"/);
  expect(out).toMatch(/<dialog[^>]*aria-labelledby="slideover-title"/);
  expect(out).toContain('id="slideover-title"');
  expect(out).toContain('aria-label="Close"');
  expect(out).toMatch(/data-sheet-body[^>]*class="[^"]*overflow-y-auto[^"]*overscroll-contain/);
  expect(out).toContain("w-120");
  expect(out).toContain("backdrop:bg-ink/20");
  expect(out).not.toContain("w-[");
  expect(out).toMatch(/<footer[^>]*>[\s\S]*Go/);
  expect(html(<SlideOver title="t" onClose={() => {}}><p /></SlideOver>)).not.toContain("<footer");
});
test("AC-4: Esc and backdrop click call onClose once; a click inside does not", () => {
  let n = 0;
  const dialog = {};
  const h = slideOverHandlers(() => { n++; }, () => dialog);
  let prevented = false;
  h.onCancel({ preventDefault: () => { prevented = true; } });
  expect(prevented).toBe(true);
  expect(n).toBe(1);
  h.onClick({ target: dialog });
  expect(n).toBe(2);
  h.onClick({ target: {} });
  expect(n).toBe(2);
});
test("AC-6: slide uses motion tokens; reduced motion zeroes them", async () => {
  const css = await Bun.file(new URL("../../styles.css", import.meta.url)).text();
  const block = css.match(/dialog\[data-slideover\]\s*\{[^}]*\}/)?.[0] ?? "";
  expect(block).toContain("var(--motion-move-slow)");
  expect(block).toContain("var(--ease-out)");
  expect(block).toContain("translateX(100%)");
  expect(css).toMatch(/@starting-style[\s\S]*dialog\[data-slideover\]\[open\]/);
  const theme = await Bun.file(new URL("../../ds/theme.css", import.meta.url)).text();
  expect(theme).toMatch(/prefers-reduced-motion: reduce[\s\S]*--motion-move-slow: 0s/);
});
test("AC-3/AC-13: only SlideOver declares data-sheet; no arbitrary Tailwind or inline style in touched files", async () => {
  const { Glob } = await import("bun");
  const root = new URL("../../", import.meta.url).pathname;
  const hits: string[] = [];
  for await (const f of new Glob("**/*.tsx").scan(root)) {
    if (f.includes(".test.")) continue;
    if ((await Bun.file(root + f).text()).includes("data-sheet=")) hits.push(f);
  }
  expect(hits).toEqual(["components/shell/SlideOver.tsx"]);
  for (const f of ["components/shell/SlideOver.tsx", "screens/Detail.tsx", "screens/PlanChip.tsx", "screens/DecisionPane.tsx", "screens/Inbox.tsx", "components/shell/AppShell.tsx"]) {
    const src = await Bun.file(root + f).text();
    expect(src).not.toMatch(/\b[a-z-:]+-\[[^\]]+\]/);
    expect(src).not.toContain("style=");
  }
});

test("M3: focus returns to the opener only after the modal dialog is closed (inert page drops focus())", () => {
  const order: string[] = [];
  const dialog = { open: true, close() { order.push("close"); this.open = false; } };
  const opener = { isConnected: true, focus() { order.push(dialog.open ? "focus-while-modal" : "focus"); } };
  restoreFocus(dialog, opener);
  expect(order).toEqual(["close", "focus"]);
  const gone = { isConnected: false, focus() { order.push("bad"); } };
  restoreFocus({ open: false, close() {} }, gone);
  restoreFocus(null, null);
  expect(order).toEqual(["close", "focus"]);
});
