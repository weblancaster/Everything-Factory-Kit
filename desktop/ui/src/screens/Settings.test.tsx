import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { COPY, SettingsView } from "./Settings";
import { getUiStatus, reloadUi } from "@/uiStatus";
import { parseRoute } from "@/routes";

test("installed bundle: shell version, UI version, source and Reload UI button", () => {
  const out = html(<SettingsView status={{ shell_version: "0.1.0", ui_version: "0.1.4", source: "installed" }} onReload={() => undefined} />);
  expect(out).toContain('data-testid="shell-version">0.1.0<');
  expect(out).toContain('data-testid="ui-version">0.1.4<');
  expect(out).toContain(`data-testid="ui-source">${COPY.sources.installed}<`);
  expect(out).toContain(">Reload UI<");
});

test("bundled source label, reloading disables the button", () => {
  const out = html(<SettingsView status={{ shell_version: "0.1.0", ui_version: "0.1.0", source: "bundled" }} reloading onReload={() => undefined} />);
  expect(out).toContain(COPY.sources.bundled);
  expect(out).toMatch(/<button[^>]*disabled/);
  expect(out).toContain(">Reloading…<");
});

test("loading, error and browser states", () => {
  expect(html(<SettingsView loading />)).toContain('aria-busy="true"');
  expect(html(<SettingsView error />)).toContain('role="alert"');
  const b = html(<SettingsView browser />);
  expect(b).toContain(COPY.browser);
  expect(b).not.toContain("Reload UI");
});

test("ui_status payload is validated and reload invokes ui_reload", async () => {
  expect(await getUiStatus(async () => ({ shell_version: "1", ui_version: "2", source: "bundled" }))).toEqual({ shell_version: "1", ui_version: "2", source: "bundled" });
  await expect(getUiStatus(async () => ({ shell_version: "1" }))).rejects.toThrow();
  const calls: string[] = [];
  await reloadUi(async (c) => { calls.push(c); });
  expect(calls).toEqual(["ui_reload"]);
});

test("#settings route", () => {
  expect(parseRoute("#settings")).toEqual({ kind: "settings" });
});
