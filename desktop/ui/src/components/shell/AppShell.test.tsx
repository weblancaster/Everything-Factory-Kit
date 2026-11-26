import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AppShell } from "./AppShell";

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

test("factories nav: All factories link then New factory button above the caption (AC-1, AC-2)", () => {
  const out = html(<AppShell {...base} onNewFactory={() => undefined}><p /></AppShell>);
  const nav = out.match(/aria-label="Factories"[\s\S]*?<\/nav>/)![0];
  expect(out.match(/href="#factories"/g)?.length).toBe(1);
  const all = nav.indexOf('href="#factories"'), add = nav.indexOf("New factory"), cap = nav.indexOf(">Factories<"), row = nav.indexOf("Alpha");
  expect(all).toBeGreaterThan(-1);
  expect(all < add && add < cap && cap < row).toBe(true);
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

test("no New factory button without a handler; empty registry shows a caption only", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).not.toContain("New factory");
  const out = html(<AppShell factories={[]} current={null} onNewFactory={() => undefined}><p /></AppShell>);
  expect(out).toContain(">No factories yet<");
  expect(out.match(/New factory/g)?.length).toBe(1);
});

test("About this app: a button in the card only with onAbout, also without controls (AC-3)", () => {
  expect(html(<AppShell {...base}><p /></AppShell>)).not.toContain("About this app");
  for (const props of [base, { factories: [], current: null }]) {
    const out = html(<AppShell {...props} onAbout={() => undefined}><p /></AppShell>);
    expect(out.match(/About this app/g)?.length).toBe(1);
    expect(out).toMatch(/<button type="button"[^>]*>[\s\S]*?About this app/);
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
