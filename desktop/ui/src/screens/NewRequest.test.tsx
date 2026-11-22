import type { ReactNode } from "react";
import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { NewRequestView, type NewRequestViewProps } from "./NewRequest";
import { InboxView, GetStartedPane } from "./Inbox";
import { CLEAR, EMPTY, FULL } from "./overview.fixtures";
import { newRequestKey } from "@/inbox";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const view = (p: Partial<NewRequestViewProps>) => html(<NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" {...p} />);
const sendBtn = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?(Send request|Try again)[\s\S]*?<\/button>/)?.[0] ?? "";

test("inline composer: collapsed when idle, expands on focus or text, no slide-over", () => {
  const idle = view({});
  expect(idle).toContain("data-composer");
  expect(idle).not.toContain("data-slideover");
  expect(idle).toContain('rows="1"');
  expect(text(idle)).not.toContain("Send request");
  const out = view({ focused: true });
  expect(out).toContain('rows="5"');
  expect(text(out)).toContain("0 B / 64 KB");
  expect(text(out)).toContain("Nothing is built until you approve it");
  expect(sendBtn(out)).toContain('disabled=""');
  expect(out).toContain("motion-reduce:animate-none");
  const ok = view({ text: "build a hello page" });
  expect(sendBtn(ok)).not.toContain('disabled=""');
  expect(ok).toContain('placeholder="build-a-hello-page"');
});

test("AC-8 invalid: whitespace, over 64 KB, bad id show inline errors and disable Send", () => {
  expect(text(view({ text: "   ", touched: true }))).toContain("Describe what you want built.");
  const big = view({ text: "a".repeat(64 * 1024 + 1), touched: true });
  expect(text(big)).toContain("Too long (max 64 KB).");
  expect(sendBtn(big)).toContain('disabled=""');
  const id = view({ text: "x", planId: "a:b" });
  expect(id).toContain('aria-invalid="true"');
  expect(sendBtn(id)).toContain('disabled=""');
});

test("AC-8 sending: Send aria-busy, fields disabled", () => {
  const out = view({ text: "x", phase: { kind: "sending" } });
  expect(sendBtn(out)).toContain('aria-busy="true"');
  expect(out).toMatch(/<textarea[^>]*disabled=""/);
});

test("AC-8 error: code + copy, text preserved, Try again", () => {
  const out = view({ text: "keep me", phase: { kind: "error", error: { code: "PLAN_EXISTS", message: "plan ask-x already exists" } } });
  expect(text(out)).toContain("Couldn't send. PLAN_EXISTS");
  expect(text(out)).toContain("already exists");
  expect(out).toContain(">keep me</textarea>");
  expect(sendBtn(out)).toContain("Try again");
});

test("AC-8 success: Sent note, View in Pipeline (planning); daemon-stopped warning", () => {
  const out = view({ text: "x", phase: { kind: "success", planId: "hello" } });
  expect(text(out)).toContain("The planner is working on “x” (hello).");
  const long = view({ text: "Add a healthz endpoint. Return 200.", phase: { kind: "success", planId: "add-a-healthz-endpoint-return-200" } });
  expect(text(long)).toContain("The planner is working on “Add a healthz endpoint” (add-a-healthz-endpoint-return-200).");
  expect(out).toContain('href="#f/f1/board?stage=planning"');
  expect(text(out)).not.toContain("daemon isn't running");
  const down = view({ text: "x", phase: { kind: "success", planId: "hello" }, daemon: "stopped" });
  expect(text(down)).toContain("The planner won't start until the daemon runs.");
  expect(down).toContain('href="#f/f1/health"');
});

test("AC-5 no PLAN role: warn note, Send disabled; unknown roles keep Send enabled", () => {
  const out = view({ text: "x", hasPlanRole: false });
  expect(text(out)).toContain("This factory has no planner role");
  expect(text(out)).toContain("efk apply");
  expect(sendBtn(out)).toContain('disabled=""');
  expect(sendBtn(view({ text: "x", hasPlanRole: null }))).not.toContain('disabled=""');
});

test("AC-9: the composer has no approve control", () => {
  for (const ph of [{ kind: "editing" }, { kind: "success", planId: "p" }] as const) {
    expect(text(view({ text: "x", phase: ph }))).not.toMatch(/Approve/);
  }
});

const ib = (data: typeof FULL, composer?: ReactNode) => html(
  <InboxView data={data} factoryId="f1" factoryName="F" controls={{ daemon: "running", killswitch: false }} selected={null} onSelect={() => undefined} lastVisit={null} now={new Date(data.generated_at)} composer={composer} />,
);
const COMPOSER = <NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" />;

test("AC-10: inline composer sits under the Inbox header; no New request button", () => {
  const full = ib(FULL, COMPOSER);
  expect(full).toMatch(/<\/header>\s*<section[^>]*data-composer/);
  expect(full).not.toMatch(/<button[^>]*>[\s\S]*?New request[\s\S]*?<\/button>/);
  const empty = ib(EMPTY, COMPOSER);
  expect(text(empty)).toContain("Nothing to decide yet");
  expect((empty.match(/data-composer/g) ?? []).length).toBe(1);
  expect(ib(CLEAR, COMPOSER)).toContain("data-composer");
  expect(ib(FULL)).not.toContain("data-composer");
});

test("empty factory copy points at New request", () => {
  const out = text(html(<GetStartedPane controls={{ daemon: "running", killswitch: false }} />));
  expect(out).toContain("New request");
  expect(out).not.toContain("Ask your AI session");
});

test("AC-10: n focuses the composer only when not typing and no dialog is open", () => {
  expect(newRequestKey("n", { typing: false, dialogOpen: false, mod: false })).toBe(true);
  expect(newRequestKey("n", { typing: true, dialogOpen: false, mod: false })).toBe(false);
  expect(newRequestKey("n", { typing: false, dialogOpen: true, mod: false })).toBe(false);
  expect(newRequestKey("n", { typing: false, dialogOpen: false, mod: true })).toBe(false);
  expect(newRequestKey("j", { typing: false, dialogOpen: false, mod: false })).toBe(false);
});

test("autonomy: option hidden unless offered; checkbox + ceiling; autonomous footer and success copy", () => {
  expect(view({ text: "x" })).not.toContain("Run autonomously");
  const off = view({ text: "x", autonomyOption: true });
  expect(text(off)).toContain("Run autonomously");
  expect(off).not.toContain("Autonomy ceiling");
  const on = view({ text: "x", autonomyOption: true, autonomous: true });
  expect(on).not.toContain("Autonomy ceiling");
  expect(on).not.toContain("<select");
  expect(text(on)).toContain("It will run without approvals up to reversible effects");
  const conf = view({ text: "x", autonomyOption: true, autonomous: true, phase: { kind: "confirm", what: "run request x autonomously: agents will approve", token: "t" } });
  expect(text(conf)).toContain("Confirm and send");
  expect(text(conf)).toContain("agents will approve");
  const ok = view({ text: "x", phase: { kind: "success", planId: "hello", autonomous: "financial" } });
  expect(text(ok)).toContain("It will run without approvals up to financial");
});
