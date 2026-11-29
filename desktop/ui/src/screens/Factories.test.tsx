import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { FactoriesView, COPY } from "./Factories";
import { DAEMON_COPY, REASON_COPY, factoryRowLabel } from "@/components/ds/FactoryRow";
import { toRowModel, type FactoryRow } from "@/factories";
import { newFactoryRemoteNote } from "@/remote";
import type { QueryClient } from "@tanstack/react-query";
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
  expect(out).toContain(esc("Open a repo in a terminal and run `efk interview start`, then `efk init` and `efk daemon install` to register it here."));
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

test("New factory: one header button in every state, never inside the empty state; no own <main> (AC-5, AC-4)", () => {
  const f = () => undefined;
  const states = [
    <FactoriesView rows={[ok("a", "Alpha")]} onNewFactory={f} />,
    <FactoriesView rows={[]} onNewFactory={f} />,
    <FactoriesView loading onNewFactory={f} />,
    <FactoriesView error={{ code: "NOT_INSTALLED", message: "m" }} onNewFactory={f} />,
  ];
  for (const el of states) {
    const out = html(el);
    expect(out.match(/New factory/g)?.length).toBe(1);
    expect(out.match(/<header[\s\S]*?<\/header>/)![0]).toContain("New factory");
    expect(out).not.toContain("<main");
  }
  expect(html(<FactoriesView rows={[]} />)).not.toContain("New factory");
});

test("New factory in remote mode: a disabled header button, the note right under the header (AC-2)", () => {
  const out = html(<FactoriesView rows={[]} newFactoryNote="N" />);
  expect(out.match(/New factory/g)?.length).toBe(1);
  const header = out.match(/<header[\s\S]*?<\/header>/)![0];
  expect(header).toContain("New factory");
  expect(header.match(/<button[^>]*>/)![0]).toContain('disabled=""');
  expect(out.match(/>N</g)?.length).toBe(1);
  expect(out.indexOf(">N<")).toBeGreaterThan(out.indexOf("</header>"));
  expect(out).toContain('</header><p class="m-0 text-label text-ink-2">N</p>');
});

test("New factory in local mode: still enabled, and a note is never shown (AC-3)", () => {
  const out = html(<FactoriesView rows={[]} onNewFactory={() => undefined} newFactoryNote="N" />);
  expect(out.match(/New factory/g)?.length).toBe(1);
  expect(out.match(/<header[\s\S]*?<\/header>/)![0].match(/<button[^>]*>/)![0]).not.toContain('disabled=""');
  expect(out).not.toContain(">N<");
});

test("New factory with neither a handler nor a note (browser preview): no button, no note paragraph, the panel follows the header (States table)", () => {
  const out = html(<FactoriesView rows={[]} />);
  expect(out).not.toContain("New factory");
  expect(out).toContain('</header><section aria-label="Factories"');
});

test("#factories renders inside the AppShell: sidebar, no Views nav, one <main> (AC-4)", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { OverviewScreen } = await import("./OverviewScreen");
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const had = "window" in g;
  g.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {}, location: { hash: "#factories" } };
  let out: string;
  try {
    out = html(<QueryClientProvider client={new QueryClient()}><OverviewScreen hash="#factories" previewState="many" /></QueryClientProvider>);
  } finally {
    if (!had) delete g.window;
  }
  expect(out).toContain('aria-label="Sidebar"');
  expect(out).not.toContain('aria-label="Views"');
  expect(out.match(/<main/g)?.length).toBe(1);
  expect(out.match(/<a[^>]*href="#factories"[^>]*>/)![0]).toContain('aria-current="page"');
  expect(out.match(/New factory/g)?.length).toBe(2);
});

test("New factory button looks like the Inbox New request button: same classes, Plus icon (AC-6)", async () => {
  const { InboxView } = await import("./Inbox");
  const { EMPTY } = await import("./overview.fixtures");
  const btn = (out: string, label: string) => [...out.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => b.includes(label))!;
  const nf = btn(html(<FactoriesView rows={[]} onNewFactory={() => undefined} />), "New factory");
  const nr = btn(html(<InboxView factoryId="f" factoryName="F" data={EMPTY} controls={{ daemon: "running", killswitch: false }} selected={null} onSelect={() => undefined} lastVisit={null} now={new Date(0)} onNewRequest={() => undefined} />), "New request");
  const cls = (b: string) => b.match(/^<button[^>]*class="([^"]*)"/)![1];
  expect(cls(nf)).toBe(cls(nr));
  expect(nf).toContain("lucide-plus");
  expect(nr).toContain("lucide-plus");
  const header = html(<FactoriesView rows={[]} onNewFactory={() => undefined} />).match(/<header[^>]*>/)![0];
  expect(header).toContain('class="flex items-start justify-between gap-3"');
});

// ---- Remote mode wiring: OverviewScreen hands the note to the sidebar and to All factories (AC-6) ----
// SSR with query data seeded into the cache: `tauri` is false here, so nothing fetches and `remote_status` and the registry read the seed.
const remoteConn = { mode: "remote" as const, hostname: "ms-a2", address: "ms-a2:7643", version: "0.9.0", build: "abc1234" };
async function overviewHtml(seed: (qc: QueryClient) => void): Promise<string> {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { OverviewScreen } = await import("./OverviewScreen");
  const qc = new QueryClient();
  seed(qc);
  const store = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  const had = "window" in g;
  g.window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {}, location: { hash: "#factories" } };
  try {
    return html(<QueryClientProvider client={qc}><OverviewScreen hash="#factories" previewState="many" /></QueryClientProvider>);
  } finally {
    if (!had) delete g.window;
  }
}
const newFactoryButtons = (out: string) => [...out.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).filter((b) => b.includes("New factory"));
const openTag = (button: string) => button.match(/^<button[^>]*>/)![0];

test("remote mode: OverviewScreen shows New factory disabled in the sidebar and in the header, with the note, before and after the registry loads (AC-6)", async () => {
  const note = newFactoryRemoteNote("ms-a2");
  const phases: [string, FactoryRow[] | undefined][] = [["registry loading: ShellRoute's own FactoriesView", undefined], ["registry loaded: LiveFactories", previewRows("many")]];
  for (const [phase, rows] of phases) {
    const out = await overviewHtml((qc) => {
      qc.setQueryData(["remote_status"], remoteConn);
      if (rows) qc.setQueryData(["factories", "many"], rows);
    });
    const buttons = newFactoryButtons(out);
    expect([phase, buttons.length]).toEqual([phase, 2]);
    for (const b of buttons) expect([phase, openTag(b).includes('disabled=""')]).toEqual([phase, true]);
    // The note: the sidebar row's title, its sr-only span, and the paragraph under the header.
    expect([phase, out.split(note).length - 1]).toEqual([phase, 3]);
    expect([phase, out.includes(`<span id="new-factory-note" class="sr-only">${note}</span>`)]).toEqual([phase, true]);
    expect([phase, out.includes(`</header><p class="m-0 text-label text-ink-2">${note}</p>`)]).toEqual([phase, true]);
  }
});

test("local mode: OverviewScreen leaves both New factory buttons enabled and shows no note (AC-6)", async () => {
  const seeds: [string, (qc: QueryClient) => void][] = [["no connection read yet (browser preview)", () => undefined], ["remote_status: local", (qc) => void qc.setQueryData(["remote_status"], { mode: "local" })]];
  for (const [name, seed] of seeds) {
    const out = await overviewHtml(seed);
    const buttons = newFactoryButtons(out);
    expect([name, buttons.length]).toEqual([name, 2]);
    for (const b of buttons) expect([name, openTag(b).includes('disabled=""')]).toEqual([name, false]);
    expect([name, out.includes("new-factory-note")]).toEqual([name, false]);
    expect([name, out.includes("New factories are set up")]).toEqual([name, false]);
  }
});
