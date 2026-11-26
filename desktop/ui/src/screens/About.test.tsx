import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AboutView, type AboutState } from "./About";
import { FactorySwitcher } from "@/components/ds/FactorySwitcher";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const noop = () => undefined;
const now = new Date("2026-11-19T12:00:00Z");
const view = (state: AboutState) => html(<AboutView state={state} now={now} onRetry={noop} onReload={noop} onClose={noop} />);
const data = { shell_version: "0.1.0", ui_version: "0.1.0-ui.20261119000000", source: "installed" as const, last_install_at: "2026-11-19T11:50:00Z", skipped_bad: [] as string[] };

test("installed: rows, enabled Reload UI", () => {
  const out = view({ status: "ready", data });
  const t = text(out);
  expect(t).toContain("App shell 0.1.0");
  expect(t).toContain("UI 0.1.0-ui.20261119000000 (installed)");
  expect(t).toContain("Last UI install 10 min ago");
  expect(out).not.toMatch(/<button[^>]*disabled=""[^>]*>(<span[^>]*>)?Reload UI/);
  expect(t).not.toContain("Using bundled UI");
});

test("bundled: Reload UI disabled with text, never install, skipped bad rows", () => {
  const out = view({ status: "ready", data: { ...data, ui_version: null, source: "bundled", last_install_at: null, skipped_bad: ["0.1.0-ui.20261119000001"] } });
  const t = text(out);
  expect(out).toMatch(/<button[^>]*disabled=""[^>]*>(<span[^>]*>)?Reload UI/);
  expect(t).toContain("Using bundled UI");
  expect(t).toContain("Last UI install never");
  expect(t).toContain("Skipped bad UI 0.1.0-ui.20261119000001");
});

test("error shows copy and Retry; loading shows status", () => {
  const e = text(view({ status: "error" }));
  expect(e).toContain("Could not read UI status");
  expect(e).toContain("Retry");
  expect(text(view({ status: "loading" }))).toContain("Loading");
});

test("About menu item sits after the separator and before All factories, only when wired", () => {
  const props = { current: { id: "a", name: "A" }, options: [{ id: "a", name: "A" }], onSelect: noop, onAll: noop, defaultOpen: true };
  const out = html(<FactorySwitcher {...props} onAbout={noop} />);
  expect(out.indexOf("role=\"separator\"")).toBeLessThan(out.indexOf("About this app"));
  expect(out.indexOf("About this app")).toBeLessThan(out.indexOf(">All factories<"));
  expect(html(<FactorySwitcher {...props} />)).not.toContain("About this app");
});

test("aboutHandler: the sidebar About row exists only in Tauri (AC-3)", async () => {
  const { aboutHandler } = await import("./About");
  const open = () => undefined;
  expect(aboutHandler(true, open)).toBe(open);
  expect(aboutHandler(false, open)).toBeUndefined();
});
