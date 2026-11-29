import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AppShell, ShellActionsContext } from "./AppShell";
import type { OverviewResources } from "@/overview";

const base = {
  factories: [{ id: "a", name: "Alpha", needsYou: 3, href: "#f/a/inbox" }, { id: "b", name: "Beta", needsYou: 0, href: "#f/b/inbox" }],
  current: "a",
  views: [
    { id: "inbox" as const, label: "Inbox", href: "#f/a/inbox", count: 3 },
    { id: "pipeline" as const, label: "Pipeline", href: "#f/a/board" },
    { id: "activity" as const, label: "Activity", href: "#f/a/activity" },
    { id: "health" as const, label: "Health", href: "#f/a/health" },
  ],
  view: "inbox" as const,
  controls: { daemon: "running" as const, killswitch: false },
};

test("factories: current marked, count only when > 0 (AC-3)", () => {
  const out = html(<AppShell {...base}><p>x</p></AppShell>);
  expect(out).toMatch(/href="#f\/a\/inbox" aria-current="page"[^>]*>[\s\S]*?Alpha[\s\S]*?>3</);
  expect(out.match(/href="#f\/b\/inbox"[\s\S]*?<\/a>/)![0]).not.toContain('data-tone="human"');
  expect(out.match(/href="#f\/b\/inbox"[^>]*>/)![0]).not.toContain("aria-current");
});
test("views in order with the current one marked", () => {
  const out = html(<AppShell {...base} view="health"><p /></AppShell>);
  const nav = out.match(/aria-label="Views"[\s\S]*?<\/nav>/)![0];
  expect([...nav.matchAll(/<span class="flex-1">([^<]+)</g)].map((m) => m[1])).toEqual(["Inbox", "Pipeline", "Activity", "Health"]);
  expect(nav).toMatch(/href="#f\/a\/health" aria-current="page"/);
});
test("loading factory count renders no badge", () => {
  const out = html(<AppShell {...base} factories={[{ id: "a", name: "Alpha", needsYou: null, href: "#f/a/inbox" }]}><p /></AppShell>);
  expect(out.match(/aria-label="Factories"[\s\S]*?<\/nav>/)![0]).not.toContain("data-tone");
});
test("controls render text, never colour only (AC-4)", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).toMatch(/Running[\s\S]*Off</);
  expect(html(<AppShell {...base} controls={{ daemon: "stopped", killswitch: true }}><p /></AppShell>)).toMatch(/Stopped[\s\S]*On</);
  expect(html(<AppShell {...base} controls={{ daemon: "not_installed", killswitch: null }}><p /></AppShell>)).toMatch(/Not installed[\s\S]*Unknown/);
});
test("AC-1: no right column: the only <aside> is the sidebar and main is flex-1", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  expect(out.match(/<aside/g)?.length).toBe(1);
  expect(out).toContain('<aside aria-label="Sidebar"');
  expect(out).toMatch(/<main class="[^"]*flex-1/);
  expect(out.slice(out.indexOf("</main>") + 7)).toBe("</div>");
  expect(out).toContain("h-screen overflow-hidden");
});
test("mac title bar: empty drag strips in sidebar and main, hidden unless data-platform=mac", () => {
  const out = html(<AppShell {...base}><p>x</p></AppShell>);
  const strips = [...out.matchAll(/<div data-tauri-drag-region="true"[^>]*><\/div>/g)].map((m) => m[0]);
  expect(strips.length).toBe(2);
  for (const s of strips) {
    expect(s).toContain('aria-hidden="true"');
    expect(s).toMatch(/class="[^"]*\bhidden mac:block h-10\b/);
  }
  expect(out.match(/<aside[^>]*>([\s\S]*?)<p/)![1]).toContain("data-tauri-drag-region");
  expect(out.match(/<main[^>]*>(<div[^>]*>)/)![1]).toMatch(/data-tauri-drag-region[^>]*sticky -top-6[^>]*bg-canvas/);
});

test("notifications toggle renders in the server render with its label", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  expect(out).toContain("Notifications: On. Click to change.");
});

test("brand: factory mark + Everything Factory wordmark, no EFK text (AC-7)", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  expect(out).toContain('d="M3 21V10l5 3V10l5 3V6l8 4v11z"');
  expect(out).toContain('stroke="var(--accent)"');
  expect(out).toContain(">Everything Factory<");
  expect(out).not.toContain(">EFK<");
});

test("factories nav: All factories, Marketplace, then New factory above the caption (AC-1, AC-2, AC-13)", () => {
  const out = html(<AppShell {...base} onNewFactory={() => undefined}><p /></AppShell>);
  const nav = out.match(/aria-label="Factories"[\s\S]*?<\/nav>/)![0];
  expect(out.match(/href="#factories"/g)?.length).toBe(1);
  expect(out.match(/href="#marketplace"/g)?.length).toBe(1);
  const all = nav.indexOf('href="#factories"'), mk = nav.indexOf('href="#marketplace"'), add = nav.indexOf("New factory"), cap = nav.indexOf(">Factories<"), row = nav.indexOf("Alpha");
  expect(all).toBeGreaterThan(-1);
  expect(all < mk && mk < add && add < cap && cap < row).toBe(true);
  expect(nav).toContain(">Marketplace<");
  expect(nav).toMatch(/<button type="button"[^>]*>[\s\S]*?New factory/);
  expect(nav.match(/<a[^>]*href="#factories"[^>]*>/)![0]).not.toContain("aria-current");
});

test("All factories is current when no factory is selected; no Views nav, no per-factory rows (AC-1, AC-4)", () => {
  const out = html(<AppShell factories={base.factories} current={null}><p /></AppShell>);
  expect(out.match(/<a[^>]*href="#factories"[^>]*>/)![0]).toContain('aria-current="page"');
  expect(out).not.toContain('aria-label="Views"');
  expect(out).not.toContain("Daemon");
  expect(out).not.toContain("Killswitch");
  expect(out).toContain("Notifications: On. Click to change.");
  expect(out).toContain("Theme");
});

test("page=marketplace: exactly one aria-current page, on the Marketplace link (AC-13)", () => {
  const out = html(<AppShell factories={base.factories} current={null} page="marketplace"><p /></AppShell>);
  expect(out.match(/aria-current="page"/g)?.length).toBe(1);
  expect(out.match(/<a[^>]*href="#marketplace"[^>]*>/)![0]).toContain('aria-current="page"');
  expect(out.match(/<a[^>]*href="#factories"[^>]*>/)![0]).not.toContain("aria-current");
});

test("a selected factory never marks Marketplace current", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  expect(out.match(/<a[^>]*href="#marketplace"[^>]*>/)![0]).not.toContain("aria-current");
});

test("no New factory button without a handler; empty registry shows a caption only", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).not.toContain("New factory");
  const out = html(<AppShell factories={[]} current={null} onNewFactory={() => undefined}><p /></AppShell>);
  expect(out).toContain(">No factories yet<");
  expect(out.match(/New factory/g)?.length).toBe(1);
});

test("About: a button in the card only with onAbout, also without controls; its text is exactly About (AC-3, AC-13)", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).not.toContain(">About<");
  for (const props of [base, { factories: [], current: null }]) {
    const out = html(<AppShell {...props} onAbout={() => undefined}><p /></AppShell>);
    expect(out.match(/>About</g)?.length).toBe(1);
    expect(out).not.toContain("About this app");
    expect(out).toMatch(/<button type="button" data-status-row="about"[^>]*>[\s\S]*?<span class="min-w-0 truncate">About<\/span><\/button>/);
  }
});

const card = (out: string) => out.slice(out.indexOf('aria-label="Factory status"'), out.indexOf("</section>"));
test("status card: every row is one h-8 line, label truncates and the right slot never shrinks", () => {
  const out = card(html(<AppShell {...base} controls={{ ...base.controls, autonomy: "1 plan" }} onAbout={() => undefined}><p /></AppShell>));
  const rows = [...out.matchAll(/data-status-row="([^"]+)"[^>]*class="([^"]*)"|class="([^"]*)"[^>]*data-status-row="([^"]+)"/g)];
  const names = rows.map((m) => m[1] ?? m[4]);
  expect(names).toEqual(["daemon", "killswitch", "autonomy", "notifications", "theme", "about"]);
  for (const m of rows) expect(m[2] ?? m[3]).toMatch(/\bh-8\b/);
  expect(out.match(/<span class="min-w-0 truncate">/g)?.length).toBe(6);
  expect(out.match(/<span class="ml-auto shrink-0[^"]*">/g)?.length).toBe(5);
});
test("status card: a divider separates factory rows from app rows, only when a factory is selected", () => {
  expect(card(html(<AppShell {...base}><p /></AppShell>))).toMatch(/Killswitch[\s\S]*data-status-divider[\s\S]*Notifications/);
  expect(card(html(<AppShell factories={[]} current={null}><p /></AppShell>))).not.toContain("data-status-divider");
});
test("only the navs scroll: the status card sits outside the scroll area, pinned at the bottom", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  expect(out).toMatch(/<aside[^>]*class="[^"]*\boverflow-hidden\b/);
  const scroll = out.slice(out.indexOf("data-sidebar-scroll"), out.indexOf('aria-label="Factory status"'));
  expect(scroll).toMatch(/class="[^"]*\bmin-h-0 flex-1[^"]*overflow-y-auto/);
  expect(scroll).toContain('aria-label="Views"');
  expect(out.slice(out.indexOf('aria-label="Factory status"'))).not.toContain("data-sidebar-scroll");
});
test("nav scroll area keeps 4px inside its clip on every side, so the first/last item's focus ring and shadow show", () => {
  const out = html(<AppShell {...base}><p /></AppShell>);
  const cls = out.match(/data-sidebar-scroll[^>]*class="([^"]*)"/)![1].split(" ");
  // 2px focus width + 2px offset: horizontal room comes from px-4, vertical from py-1 (offset by -my-1 so layout is unchanged).
  for (const c of ["-mx-4", "px-4", "-my-1", "py-1"]) expect(cls).toContain(c);
});

// ---- Resources group (plan: sidebar factory resources) ----
const RES: OverviewResources = { sampled_at: "2026-11-26T19:50:00Z", cpu_pct: 3.4, mem_bytes: 431996928, processes: 7, workspaces_bytes: 1861306100, workspaces_sampled_at: "2026-11-26T19:49:30Z" };
const NULLS: OverviewResources = { sampled_at: null, cpu_pct: null, mem_bytes: null, processes: null, workspaces_bytes: null, workspaces_sampled_at: null };
const withRes = (daemon: "running" | "stopped" | "not_installed" | "unknown", resources: OverviewResources | null | undefined) =>
  card(html(<AppShell {...base} controls={{ daemon, killswitch: false, resources }} onAbout={() => undefined}><p /></AppShell>));
const resRows = (out: string) => [...out.matchAll(/data-resource-row="([^"]+)"[^>]*>[\s\S]*?<dt[^>]*>([^<]+)<\/dt><dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => [m[1], m[2], m[3].replace(/<[^>]+>/g, "|")]);
const dividers = (out: string) => out.match(/data-status-divider/g)?.length ?? 0;

test("AC-9 fresh sample: CPU, Memory, Workspaces in a <dl>, process count as the CPU row tooltip", () => {
  const out = withRes("running", RES);
  expect(out).toContain(">Resources<");
  expect(resRows(out)).toEqual([["cpu", "CPU", "3%"], ["memory", "Memory", "412 MB"], ["workspaces", "Workspaces", "1.7 GB"]]);
  expect(out).toMatch(/data-resource-row="cpu"[^>]*title="7 processes"|title="7 processes"[^>]*data-resource-row="cpu"/);
  expect(dividers(out)).toBe(2);
  expect(out).not.toMatch(/data-status-row="(cpu|memory|workspaces)"/);
});
test("AC-9 first sample only (fresh sampled_at, cpu_pct null): CPU and Memory show … named Measuring", () => {
  const out = withRes("running", { ...NULLS, sampled_at: new Date().toISOString() });
  expect(resRows(out)).toEqual([["cpu", "CPU", "|…||Measuring|"], ["memory", "Memory", "|…||Measuring|"]]);
  expect(out).toContain('<span aria-hidden="true">…</span><span class="sr-only">Measuring</span>');
});
test("Q-4 running but no sample file (sampled_at null): — named No recent sample, not Measuring forever", () => {
  const out = withRes("running", NULLS);
  expect(resRows(out)).toEqual([["cpu", "CPU", "|—||No recent sample|"], ["memory", "Memory", "|—||No recent sample|"]]);
  expect(out).not.toContain("Measuring");
});
test("AC-9 hung daemon: a sample older than 15 s shows — named No recent sample", () => {
  const out = withRes("running", { ...RES, sampled_at: "2020-01-01T00:00:00Z", cpu_pct: null, mem_bytes: null, processes: null });
  expect(resRows(out)).toEqual([["cpu", "CPU", "|—||No recent sample|"], ["memory", "Memory", "|—||No recent sample|"], ["workspaces", "Workspaces", "1.7 GB"]]);
});
test("AC-9 daemon stopped or not installed: only Workspaces", () => {
  for (const d of ["stopped", "not_installed"] as const) expect(resRows(withRes(d, RES))).toEqual([["workspaces", "Workspaces", "1.7 GB"]]);
});
test("AC-9 every visible value null: no group, no second divider", () => {
  const out = withRes("stopped", NULLS);
  expect(out).not.toContain("Resources");
  expect(dividers(out)).toBe(1);
});
test("AC-7: no resources in the payload (older efk, Windows): no group, no second divider", () => {
  for (const r of [undefined, null]) {
    const out = withRes("running", r);
    expect(out).not.toContain("Resources");
    expect(out).not.toContain("<dl");
    expect(dividers(out)).toBe(1);
  }
});
test("AC-9 no factory selected: no group", () => {
  const out = card(html(<AppShell factories={base.factories} current={null} onAbout={() => undefined}><p /></AppShell>));
  expect(out).not.toContain("Resources");
});
test("AC-14: the Resources group comes last, after the About button and a second divider", () => {
  const out = withRes("running", RES);
  const about = out.indexOf('data-status-row="about"'), second = out.lastIndexOf("data-status-divider"), dl = out.indexOf("<dl");
  expect(about).toBeGreaterThan(-1);
  expect(about < second && second < dl).toBe(true);
  expect(out.slice(dl)).not.toContain("data-status-row");
});
test("resource rows: caption size, label truncates, value right-aligned and never shrinks", () => {
  const out = withRes("running", RES);
  for (const m of out.matchAll(/data-resource-row="[^"]+" [^>]*class="([^"]*)"|class="([^"]*)"[^>]*data-resource-row/g)) expect(m[1] ?? m[2]).toMatch(/\btext-caption\b/);
  expect(out.match(/<dt class="[^"]*\bmin-w-0 truncate\b/g)?.length).toBe(3);
  expect(out.match(/<dd class="[^"]*\bml-auto shrink-0\b[^"]*\btabular-nums\b/g)?.length).toBe(3);
});

test("AC-19 Connection row: absent without onConnection", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).not.toContain('data-status-row="connection"');
});
test("AC-19 Connection row: local mode reads This computer, no Remote badge, after About", () => {
  const out = card(html(<AppShell {...base} onAbout={() => undefined} onConnection={() => undefined}><p /></AppShell>));
  const row = out.slice(out.indexOf('data-status-row="connection"'), out.indexOf("</button>", out.indexOf('data-status-row="connection"')));
  expect(row).toContain('<span class="min-w-0 flex-1 truncate">This computer</span>');
  expect(row).toContain('title="Connection: This computer"');
  expect(row).not.toContain("Remote");
  expect(out.indexOf('data-status-row="about"')).toBeLessThan(out.indexOf('data-status-row="connection"'));
  expect(out).toMatch(/<button type="button" data-status-row="connection"[^>]*class="[^"]*\bh-8\b/);
});
test("AC-19 Connection row: remote mode shows the hostname and an accent Remote badge", () => {
  const out = card(html(<AppShell {...base} onConnection={() => undefined} connectionLabel="ms-a2" connectionRemote><p /></AppShell>));
  const row = out.slice(out.indexOf('data-status-row="connection"'), out.indexOf("</button>", out.indexOf('data-status-row="connection"')));
  expect(row).toContain('<span class="min-w-0 flex-1 truncate">ms-a2</span>');
  expect(row).toMatch(/data-tone="accent"[^>]*>(<span[^>]*>)?Remote</);
});
test("AC-19 Connection row: a label without connectionRemote has no Remote badge", () => {
  const out = card(html(<AppShell {...base} onConnection={() => undefined} connectionLabel="ms-a2"><p /></AppShell>));
  expect(out).toContain("ms-a2");
  expect(out).not.toContain(">Remote<");
});
test("no note and no onNewFactory: no New factory button", () => {
  const out = html(<AppShell {...base} onNewFactory={undefined} onConnection={() => undefined} connectionLabel="ms-a2" connectionRemote><p /></AppShell>);
  expect(out).not.toContain("New factory");
});

// ---- New factory in remote mode: disabled row + note (plan: New factory in remote mode) ----
const factoriesNav = (out: string) => out.match(/aria-label="Factories"[\s\S]*?<\/nav>/)![0];
const NOTE_SPAN = '<span id="new-factory-note" class="sr-only">N</span>';
const disabledRow = (out: string) => {
  const nav = factoriesNav(out);
  expect(nav.match(/New factory/g)?.length).toBe(1);
  const btn = nav.match(/<button type="button" disabled[^>]*>[\s\S]*?<\/button>/)![0];
  expect(btn).toContain("New factory");
  expect(btn).toContain('title="N"');
  expect(btn).toContain('aria-describedby="new-factory-note"');
  const cls = btn.match(/class="([^"]*)"/)![1].split(" ");
  for (const c of ["w-full", "text-left", "disabled:cursor-not-allowed", "disabled:opacity-50"]) expect(cls).toContain(c);
  expect(btn).not.toContain(NOTE_SPAN);
  expect(nav.split(NOTE_SPAN).length - 1).toBe(1);
  expect(nav).toContain("</button>" + NOTE_SPAN);
};
const enabledRow = (out: string) => {
  const btn = factoriesNav(out).match(/<button type="button"[^>]*>[\s\S]*?<\/button>/)![0];
  expect(btn).toContain("New factory");
  expect(btn).not.toContain('disabled=""');
  expect(btn).not.toContain("aria-describedby");
  expect(btn).not.toContain("title=");
  expect(out).not.toContain("new-factory-note");
  expect(out).not.toContain(">N<");
};
test("New factory in remote mode: a disabled sidebar row, titled and described by the note, which also sits in a sr-only span outside the button (AC-4)", () => {
  disabledRow(html(<AppShell factories={[]} newFactoryNote="N"><p /></AppShell>));
});
test("New factory in local mode: the sidebar row stays enabled and no note span renders (AC-5)", () => {
  enabledRow(html(<AppShell factories={[]} onNewFactory={() => undefined} newFactoryNote="N"><p /></AppShell>));
});
test("New factory note through ShellActionsContext, the path OverviewScreen uses: disabled row without a handler, enabled row with one (AC-4, AC-5)", () => {
  const ctx = (value: { onNewFactory?: () => void; newFactoryNote?: string }) =>
    html(<ShellActionsContext.Provider value={value}><AppShell factories={[]}><p /></AppShell></ShellActionsContext.Provider>);
  disabledRow(ctx({ newFactoryNote: "N" }));
  enabledRow(ctx({ onNewFactory: () => undefined, newFactoryNote: "N" }));
});
