import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { FactorySwitcher, ALL_FACTORIES } from "./FactorySwitcher";
import { LONG } from "../../gallery/fixtures";

const opts = [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }, { id: "x", name: "Broken", disabledReason: "Folder missing — re-register it" }];
const noop = () => undefined;

test("closed: menu button with current name, no menu rendered", () => {
  const out = html(<FactorySwitcher current={{ id: "a", name: "Alpha" }} options={opts} onSelect={noop} onAll={noop} />);
  expect(out).toContain('aria-haspopup="menu"');
  expect(out).toContain('aria-expanded="false"');
  expect(out).toContain('aria-label="Switch factory, current: Alpha"');
  expect(out).not.toContain('role="menu"');
});

test("open: radio items, current checked, unusable disabled with reason, All factories last", () => {
  const out = html(<FactorySwitcher current={{ id: "a", name: "Alpha" }} options={opts} onSelect={noop} onAll={noop} defaultOpen />);
  expect(out).toContain('aria-expanded="true"');
  expect(out).toContain('role="menu"');
  expect(out.match(/role="menuitemradio"/g)?.length).toBe(3);
  expect(out).toMatch(/aria-checked="true"[^>]*>.*?Alpha/);
  expect(out).toMatch(/aria-disabled="true"[^>]*>.*?Broken.*?Folder missing/);
  expect(out.lastIndexOf("menuitem\"")).toBeGreaterThan(out.lastIndexOf("menuitemradio"));
  expect(out).toContain(`>${ALL_FACTORIES}<`);
});

test("overflow: long name truncates with title", () => {
  const out = html(<FactorySwitcher current={{ id: "l", name: LONG }} options={[{ id: "l", name: LONG }]} onSelect={noop} onAll={noop} />);
  expect(out).toContain(`title="${LONG}" class="truncate"`);
});
