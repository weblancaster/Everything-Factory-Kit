import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { FactoriesView, COPY } from "./Factories";
import { DAEMON_COPY, REASON_COPY, factoryRowLabel } from "@/components/ds/FactoryRow";
import { toRowModel } from "@/factories";
import { FULL } from "./overview.fixtures";
import { PREVIEW_FACTORIES, previewInvoke, previewRows } from "./factories.fixtures";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ok = (id: string, name = id) => toRowModel({ id, name, root: `/r/${id}`, valid: true, missing: false, running: true }, { data: FULL, failures: 0 });

test("loading registry: 3 skeleton rows, aria-busy", () => {
  const out = html(<FactoriesView loading />);
  expect(out.match(/data-skeleton/g)?.length).toBe(3);
  expect(out).toContain('aria-busy="true"');
  expect(out).toContain(COPY.title);
});

test("empty registry copy", () => {
  const out = html(<FactoriesView rows={[]} />);
  expect(out).toContain("No factories yet");
  expect(out).toContain(esc("Open a repo in a terminal and run `efk interview start` (or `efk init --pack sdlc`), then `efk daemon install` to register it here."));
  expect(out).toContain("0 registered");
});

test("registry error with remediation and retry", () => {
  const out = html(<FactoriesView error={{ code: "NOT_INSTALLED", message: "m", remediation: "Install it." }} onRetry={() => undefined} />);
  expect(out).toContain("Couldn&#x27;t read the factory list. NOT_INSTALLED");
  expect(out).toContain("Install it.");
  expect(out).toContain(">Retry<");
  expect(out).toContain('role="alert"');
});

test("one factory: button row with exact numbers and daemon state", () => {
  const out = html(<FactoriesView rows={[ok("a", "Alpha")]} onOpen={() => undefined} />);
  expect(out).toContain("1 registered");
  const needs = FULL.off_path.find((b) => b.id === "needs_you")!.count;
  expect(out).toContain(`aria-label="Alpha, ${FULL.metrics.in_flight} in flight, ${needs} need you, ${FULL.metrics.released_window} released in 7 days, daemon running"`);
  expect(out.match(/<button/g)?.length).toBe(1);
  expect(out).toContain(">Daemon running<");
});

test("many: invalid + missing rows are not buttons and show the reason; error + loading rows render", () => {
  const rows = [
    ok("a"),
    toRowModel({ id: "bad", name: "bad", root: "/r/bad", valid: false, missing: false }, { failures: 0 }),
    toRowModel({ id: "gone", name: "gone", root: "/r/gone", valid: false, missing: true }, { failures: 0 }),
    toRowModel({ id: "err", name: "err", root: "/r/err", valid: true, missing: false }, { error: { code: "NOT_A_FACTORY", message: "" }, failures: 1 }),
    toRowModel({ id: "slow", name: "slow", root: "/r/slow", valid: true, missing: false }, { failures: 0 }),
    toRowModel({ id: "st", name: "st", root: "/r/st", valid: true, missing: false }, { data: FULL, error: { code: "TIMEOUT", message: "" }, failures: 2 }),
  ];
  const out = html(<FactoriesView rows={rows} onOpen={() => undefined} />);
  expect(out).toContain("6 registered");
  expect(out.match(/<button/g)?.length).toBe(4);
  expect(out).toContain(esc(REASON_COPY.invalid));
  expect(out).toContain(esc(REASON_COPY.missing));
  expect(out).toContain("Couldn&#x27;t read: NOT_A_FACTORY");
  expect(out).toContain(">Checking…<");
  expect(out).toContain('aria-label="slow, loading, checking…"');
  expect(out).toContain(">Stale · TIMEOUT<");
  expect(out).toMatch(/data-factory-row="bad" data-kind="invalid"[^>]*><div aria-describedby/);
  expect(out).toMatch(/data-factory-row="gone" data-kind="missing"[^>]*><div aria-describedby/);
});

test("long / unicode names and roots truncate with a title attr", () => {
  const long = PREVIEW_FACTORIES[1];
  const m = toRowModel(long, { data: FULL, failures: 0 });
  const out = html(<FactoriesView rows={[m]} onOpen={() => undefined} />);
  expect(out).toContain(`title="${esc(long.name)}" class="truncate`);
  expect(out).toContain(`title="${esc(long.root!)}" class="truncate`);
});

test("unknown-route notice is a status message", () => {
  expect(html(<FactoriesView rows={[]} notice />)).toContain(`<p role="status" class="m-0 rounded-lg bg-warn-fill px-4 py-2 text-label text-warn-ink">${esc(COPY.notice)}</p>`);
});

test("daemon copy for every state", () => {
  expect(Object.fromEntries(Object.entries(DAEMON_COPY).map(([k, v]) => [k, v.label]))).toEqual({
    running: "Daemon running", installed: "Installed · stopped", not_installed: "Not installed", checking: "Checking…", unknown: "Daemon unknown",
  });
  expect(factoryRowLabel({ ...ok("a"), daemon: "not_installed" })).toContain("not installed");
});

test("preview fixtures: 3 factories incl. one erroring and one invalid", async () => {
  expect(previewRows("many").map((r) => [r.id, r.valid])).toEqual([["efk-self", true], ["site", true], ["old-repo", false]]);
  const call = previewInvoke("many");
  await expect(call("overview", { id: "site" })).rejects.toMatchObject({ code: "NOT_A_FACTORY" });
  expect(await call("overview", { id: "efk-self" })).toBe(FULL);
  await expect(previewInvoke("error")("factories")).rejects.toMatchObject({ code: "NOT_INSTALLED" });
});
