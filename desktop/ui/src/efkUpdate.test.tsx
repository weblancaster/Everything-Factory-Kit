import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup as html } from "react-dom/server";
import { EFK_UPDATE_COPY, EfkSyncNoticeView, UpdateEfkButton, updateEfk } from "./efkUpdate";
import { ConfigView } from "./screens/Config";
import { previewConfig } from "./screens/config.fixtures";
import { HealthView } from "./screens/Health";
import { NewRequestView } from "./screens/NewRequest";
import { requestErrorCopy } from "./request";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

test("no UI copy points at the non-existent `efk install` command", () => {
  for (const f of sources(import.meta.dir)) {
    expect({ f, hit: /efk install(?!-self)\b/.test(readFileSync(f, "utf8")) }).toEqual({ f, hit: false });
  }
});

test("updateEfk calls install_self then refreshes; failure is returned, not thrown", async () => {
  const calls: string[] = [];
  let refreshed = 0;
  expect(await updateEfk(async (c) => { calls.push(c); return { ok: true }; }, () => { refreshed++; })).toBeNull();
  expect(calls).toEqual(["install_self"]);
  expect(refreshed).toBe(1);
  const err = await updateEfk(async () => { throw { code: "COMMAND_FAILED", message: "denied" }; }, () => { refreshed++; });
  expect(err).toEqual({ code: "COMMAND_FAILED", message: "denied" });
  expect(refreshed).toBe(1);
});

test("legacy config shows the Update efk button and no shell command", () => {
  const out = html(<ConfigView factoryId="f1" {...previewConfig("legacy")} />);
  expect(text(out)).toContain("Read-only: this efk can't edit config");
  expect(text(out)).toContain(EFK_UPDATE_COPY.config);
  expect(out).toMatch(/<button[^>]*><span[^>]*>Update efk</);
  expect(out).not.toContain("efk install");
});

test("Health NOT_INSTALLED offers Update efk instead of a shell command", () => {
  const out = html(<HealthView error={{ code: "NOT_INSTALLED", message: "efk not found" }} />);
  expect(text(out)).toContain(EFK_UPDATE_COPY.notInstalled);
  expect(out).toMatch(/<button[^>]*><span[^>]*>Update efk</);
  expect(out).not.toContain("efk install");
});

test("new request USAGE error from an older efk offers Update efk", () => {
  const error = { code: "USAGE", message: "usage: efk ask" };
  expect(requestErrorCopy(error)).toContain("update efk");
  const out = html(<NewRequestView factoryId="f1" text="x" planId="" phase={{ kind: "error", error }} hasPlanRole daemon="running" portal={false} />);
  expect(text(out)).toContain("Couldn't send. USAGE");
  expect(out).toMatch(/<button[^>]*><span[^>]*>Update efk</);
});

test("sync notice: only on failure, with Update efk and Dismiss", () => {
  expect(html(<EfkSyncNoticeView sync={{ state: "in_sync" }} />)).toBe("");
  expect(html(<EfkSyncNoticeView sync={{ state: "synced", restarted: ["a"], deferred: [], warnings: [] }} />)).toBe("");
  expect(html(<EfkSyncNoticeView sync={null} />)).toBe("");
  const out = html(<EfkSyncNoticeView sync={{ state: "failed", code: "COMMAND_FAILED", message: "permission denied" }} />);
  expect(out).toContain('role="status"');
  expect(text(out)).toContain("permission denied");
  expect(text(out)).toContain("Update efk");
  expect(text(out)).toContain("Dismiss");
});

test("UpdateEfkButton renders the design-system button", () => {
  expect(html(<UpdateEfkButton call={async () => null} />)).toMatch(/<button[^>]*class="[^"]*rounded-pill/);
});
