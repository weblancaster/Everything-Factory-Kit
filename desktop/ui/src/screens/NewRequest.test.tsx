import type { ReactNode } from "react";
import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { NewRequestView, afterTyping, settleSend, type NewRequestViewProps } from "./NewRequest";
import { InboxView, GetStartedPane } from "./Inbox";
import { CLEAR, EMPTY, FULL } from "./overview.fixtures";
import { newRequestKey } from "@/inbox";
import { readDraft, writeDraft } from "@/draft";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const view = (p: Partial<NewRequestViewProps>) => html(<NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" {...p} />);
const sendBtn = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?(Send request|Try again)[\s\S]*?<\/button>/)?.[0] ?? "";

test("inline composer: controls row hidden when empty, slides in once there is text", () => {
  const idle = view({});
  expect(idle).toContain("data-composer");
  expect(idle).not.toContain("data-slideover");
  expect(idle).not.toContain("data-controls");
  expect(text(idle)).not.toContain("Send request");
  const out = view({ text: "build a hello page" });
  expect(out).toContain("data-controls");
  expect(out).toContain("slide-in-from-top");
  expect(out).toContain("motion-reduce:animate-none");
  expect(out).toContain("flex-wrap");
  expect(text(out)).toContain("0 B / 64 KB".replace("0 B", "18 B"));
  expect(text(out)).toContain("Nothing is built until you approve it");
  expect(sendBtn(out)).not.toContain('disabled=""');
  expect(out).toContain('placeholder="build-a-hello-page"');
  expect(sendBtn(view({ text: "   " }))).toContain('disabled=""');
});

test("lifecycle: success resets to an empty editable composer with a dismissable note; second send works", () => {
  const f = { text: "first", planId: "p1", autonomous: true, phase: { kind: "sending" } as const };
  const ok = settleSend(f, { ok: true, planId: "first" }, true);
  expect(ok.text).toBe("");
  expect(ok.planId).toBe("");
  expect(ok.autonomous).toBe(false);
  expect(ok.phase.kind).toBe("success");
  const out = view({ ...ok, hasPlanRole: true });
  expect(out).not.toContain("data-controls");
  expect(out).not.toMatch(/<textarea[^>]*\sdisabled=""/);
  expect(out).toContain('role="status"');
  expect(out).toContain("Dismiss");
  expect(out).toContain(">first<".replace(">first<", "(first)"));
  // typing again hides the note and allows another send
  const typed = afterTyping(ok.phase);
  const again = view({ text: "second", phase: typed });
  expect(again).not.toContain("Dismiss");
  expect(sendBtn(again)).not.toContain('disabled=""');
  expect(settleSend({ ...f, text: "second", phase: { kind: "sending" } }, { ok: true, planId: "second" }).phase).toMatchObject({ kind: "success", planId: "second" });
});

test("lifecycle: error keeps text and options and stays editable", () => {
  const f = { text: "keep", planId: "p1", autonomous: true, phase: { kind: "sending" } as const };
  const bad = settleSend(f, { ok: false, error: { code: "PLAN_EXISTS", message: "m" } });
  expect(bad).toMatchObject({ text: "keep", planId: "p1", autonomous: true, phase: { kind: "error" } });
  const out = view({ ...bad, hasPlanRole: true, autonomyOption: true });
  expect(out).not.toMatch(/<textarea[^>]*\sdisabled=""/);
  expect(out).toContain(">keep</textarea>");
  expect(sendBtn(out)).toContain("Try again");
  expect(afterTyping(bad.phase)).toEqual({ kind: "editing" });
  expect(afterTyping({ kind: "confirm", what: "w", token: "t" }).kind).toBe("confirm");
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
  expect(full).toMatch(/<\/header>[\s\S]*<section[^>]*data-composer[\s\S]*Pipeline/);
  expect(full.indexOf("data-composer")).toBeLessThan(full.indexOf("Needs you"));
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
  expect(off).not.toMatch(/autonomy\s+ceiling/i);
  const on = view({ text: "x", autonomyOption: true, autonomous: true });
  expect(on).not.toMatch(/autonomy\s+ceiling/i);
  expect(on).not.toContain("<select");
  expect(text(on)).toContain("It will run without approvals up to reversible effects");
  const conf = view({ text: "x", autonomyOption: true, autonomous: true, phase: { kind: "confirm", what: "run request x autonomously: agents will approve", token: "t" } });
  expect(text(conf)).toContain("Confirm and send");
  expect(text(conf)).toContain("agents will approve");
  const ok = view({ text: "x", phase: { kind: "success", planId: "hello", autonomous: true } });
  expect(text(ok)).toContain("It will run without approvals up to reversible");
});

test("draft follows settleSend: success clears it, error keeps it", () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  const f = { text: "keep me", planId: "p1", autonomous: true, phase: { kind: "sending" } as const };
  writeDraft("f1", f, store);
  const bad = settleSend(f, { ok: false, error: { code: "PLAN_EXISTS", message: "m" } });
  expect(bad).toMatchObject({ text: "keep me", planId: "p1", autonomous: true });
  writeDraft("f1", bad, store);
  expect(readDraft("f1", store)).toEqual({ text: "keep me", planId: "p1", autonomous: true });
  const ok = settleSend(f, { ok: true, planId: "p1" });
  expect(ok).toMatchObject({ text: "", planId: "", autonomous: false });
  writeDraft("f1", ok, store);
  expect(m.size).toBe(0);
});
