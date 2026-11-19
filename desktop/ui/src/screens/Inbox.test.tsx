process.env.TZ = "America/Los_Angeles";
import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { InboxView } from "./Inbox";
import { CLEAR, EMPTY, FULL } from "./overview.fixtures";

const now = new Date("2026-11-17T23:55:00Z");
const p = { factoryId: "efk", factoryName: "F", controls: { daemon: "running" as const, killswitch: false }, selected: null, onSelect: () => {}, lastVisit: null, now };
const count = (out: string, id: string) => out.match(new RegExp(`data-stage="${id}"[\\s\\S]*?data-count[^>]*>([^<]*)<`))?.[1];

test("pipeline strip counts equal payload, linked to the board (AC-5)", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  for (const s of FULL.stages) expect(count(out, s.id)).toBe(String(s.count));
  expect([...out.matchAll(/data-stage="([a-z]+)"/g)].map((m) => m[1])).toEqual(FULL.stages.map((s) => s.id));
  expect(out).toContain('href="#f/efk/board?stage=queued"');
  expect(out).toContain("1 retrying");
  expect(out).toContain("awaiting you");
});
test("header: factory name and updated time", () => {
  expect(html(<InboxView {...p} data={FULL} />)).toContain("F · updated 3 min ago");
});
test("needs you lists decisions in order with kind badges; no all-clear (AC-7)", () => {
  const out = html(<InboxView {...p} data={FULL} selected="plan:billing" />);
  expect(out).toContain('aria-label="Needs you"');
  expect(out).toMatch(/aria-current="true"[\s\S]*?Approve plan billing/);
  expect(out.match(/aria-current="true"/g)?.length).toBe(1);
  const needs = out.match(/aria-label="Needs you"[\s\S]*?<\/section>/)![0];
  expect([...needs.matchAll(/id="decision-([^"]+)"/g)].map((m) => m[1])).toEqual(["self.t101", "plan:billing", "eff-9"]);
  expect(needs).toMatch(/Blocked[\s\S]*Approve plan[\s\S]*Effect/);
  expect(out).not.toContain("all caught up");
});
test("needs you shows the payload count when items are capped (I-1)", () => {
  const ov = structuredClone(FULL);
  ov.off_path.find((b) => b.id === "needs_you")!.count = 40;
  const out = html(<InboxView {...p} data={ov} />);
  expect(out).toContain("Showing 3 of 40");
  expect(out).toMatch(/data-tone="human"[^>]*>(<[^>]*>)*40</);
});
test("all clear when nothing waits (AC-9)", () => {
  const out = html(<InboxView {...p} data={CLEAR} />);
  expect(out).toContain("You&#x27;re all caught up");
  expect(out).not.toContain('aria-label="Needs you"');
  expect(out).toContain('aria-label="Latest activity"');
});
test("first run: empty activity, no all-clear (AC-10)", () => {
  const out = html(<InboxView {...p} data={EMPTY} />);
  expect(out).toContain("No activity yet");
  expect(out).not.toContain("all caught up");
});
test("banners (AC-11)", () => {
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "running", killswitch: true }} />)).toMatch(/Killswitch is on[\s\S]*Turn off…/);
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "stopped", killswitch: false }} />)).toMatch(/Daemon is not running[\s\S]*Start daemon/);
  expect(html(<InboxView {...p} data={FULL} controls={{ daemon: "not_installed", killswitch: false }} />)).toMatch(/Daemon is not installed[\s\S]*Install daemon/);
  const both = html(<InboxView {...p} data={FULL} controls={{ daemon: "stopped", killswitch: true }} />);
  expect(both.indexOf("Killswitch is on")).toBeLessThan(both.indexOf("Daemon is not running"));
  expect(html(<InboxView {...p} data={FULL} />)).not.toContain("Killswitch is on");
  expect(html(<InboxView {...p} data={FULL} />)).not.toContain("Daemon is not");
});
test("unseen rows are labelled New (AC-14)", () => {
  const out = html(<InboxView {...p} data={FULL} lastVisit="2026-11-17T23:35:00Z" />);
  const n = FULL.recent.filter((r) => r.at > "2026-11-17T23:35:00Z").length;
  expect(out.match(/>New</g)?.length).toBe(n);
  expect(out).toContain(`${n} new since your last visit`);
});
test("activity: day groups, filter tabs, status text", () => {
  const out = html(<InboxView {...p} data={FULL} />);
  // every FULL.recent row is 17 Nov PST and now is 15:55 PST 17 Nov
  expect(out).toContain(">Today<");
  expect(out).not.toContain(">Yesterday<");
  expect(out).toMatch(/role="tab" aria-selected="true"[^>]*>All</);
  expect(out).toContain(">Released<");
});
test("loading and error", () => {
  expect(html(<InboxView {...p} loading />)).toContain('aria-busy="true"');
  const err = html(<InboxView {...p} error={{ code: "NOT_A_FACTORY", message: "x", remediation: "Run efk init." }} onRetry={() => {}} />);
  expect(err).toContain("Couldn&#x27;t read the factory. NOT_A_FACTORY");
  expect(err).toContain("Retry");
});
