import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { AppShell } from "@/components/shell/AppShell";
import { mergeControls } from "./LiveInbox";
import { previewProps } from "./OverviewScreen";
import { FULL, LEGACY } from "./overview.fixtures";

const card = (state: string) => {
  const p = previewProps(state);
  const data = "data" in p ? p.data : undefined;
  const out = html(<AppShell factories={[]} current="efk" views={[]} view="inbox" controls={mergeControls(data, { daemon: "unknown", killswitch: null })} onAbout={() => undefined}><p /></AppShell>);
  return out.slice(out.indexOf('aria-label="Factory status"'), out.indexOf("</section>"));
};
const rows = (out: string) => [...out.matchAll(/data-resource-row="([^"]+)"/g)].map((m) => m[1]);

test("mergeControls carries daemon.resources from the payload; older efk has none", () => {
  expect(mergeControls(FULL, { daemon: "stopped", killswitch: false }).resources).toEqual(FULL.daemon.resources);
  expect(mergeControls(LEGACY, { daemon: "stopped", killswitch: false }).resources).toBeUndefined();
  expect(mergeControls(undefined, { daemon: "stopped", killswitch: false }).resources).toBeUndefined();
});

test("preview states, one per Resources state (AC-9)", () => {
  expect(rows(card("full"))).toEqual(["cpu", "memory", "workspaces"]);
  expect(card("full")).toMatch(/>CPU<[\s\S]*?>3%<[\s\S]*?>Memory<[\s\S]*?>412 MB<[\s\S]*?>Workspaces<[\s\S]*?>1.7 GB</);
  // First sample written (fresh sampled_at, workspaces walked), no CPU window yet.
  expect(rows(card("resmeasuring"))).toEqual(["cpu", "memory", "workspaces"]);
  expect(card("resmeasuring")).toContain(">Measuring<");
  expect(rows(card("resstale"))).toEqual(["cpu", "memory", "workspaces"]);
  expect(card("resstale")).toContain(">No recent sample<");
  expect(rows(card("resstopped"))).toEqual(["workspaces"]);
  expect(card("resnone")).not.toContain("Resources");
  expect(card("legacy")).not.toContain("Resources");
});
