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
