import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { NewRequestView, afterTyping, isSendChord, sendHint, settleSend, type NewRequestViewProps } from "./NewRequest";
import { GetStartedPane } from "./Inbox";
import { newRequestKey } from "@/inbox";
import { autonomousNote } from "@/request";
import { readDraft, writeDraft } from "@/draft";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const view = (p: Partial<NewRequestViewProps>) => html(<NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" {...p} />);
const sendBtn = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?(Send request|Try again)[\s\S]*?<\/button>/)?.[0] ?? "";

test("sheet: right-edge slide-over with every field present when empty; Send disabled", () => {
  const out = view({});
  expect(out).toContain("data-slideover");
  expect(out).toContain('id="new-request-title"');
  expect(out).toContain("data-composer");
  expect(text(out)).toContain("New request Describe what you want built. The planner turns it into a plan.");
  expect(out).toMatch(/<label[^>]*for="new-request-text"[^>]*>Request</);
  expect(out).toMatch(/<textarea[^>]*data-default-focus[^>]*rows="10"/);
  expect(out).toContain("resize-y");
  expect(out).toMatch(/<label[^>]*for="new-request-id"/);
  expect(out).toContain("font-mono");
  expect(out).toContain('placeholder="from the request"');
  expect(text(out)).toContain("Generated from your request");
  expect(text(out)).toContain("0 B / 64 KB");
  expect(text(out)).toContain("Nothing is built until you approve it");
  expect(text(out)).toContain("Cancel");
  expect(sendBtn(out)).toContain('disabled=""');
  expect(out).not.toContain("data-controls");
  expect(out).not.toContain("slide-in-from-top");
  expect(text(out)).not.toContain("Dismiss");
});

test("sheet: text enables Send; plan id helper shows the suggested id", () => {
  const out = view({ text: "build a hello page" });
  expect(sendBtn(out)).not.toContain('disabled=""');
  expect(out).toContain('placeholder="build-a-hello-page"');
  expect(text(out)).toContain("Leave empty to use build-a-hello-page");
  expect(text(out)).toContain("18 B / 64 KB");
  expect(sendBtn(view({ text: "   " }))).toContain('disabled=""');
  expect(text(out)).toContain(sendHint());
});

test("sheet: Draft saved hint only with text, in editing or error", () => {
  expect(view({})).not.toContain("data-draft-saved");
  expect(view({ text: "   " })).not.toContain("data-draft-saved");
  expect(view({ text: "x" })).toContain("data-draft-saved");
  expect(text(view({ text: "x" }))).toContain("Draft saved");
  expect(view({ text: "x", phase: { kind: "error", error: { code: "E", message: "m" } } })).toContain("data-draft-saved");
  expect(view({ text: "x", phase: { kind: "sending" } })).not.toContain("data-draft-saved");
});

test("sheet: Discard draft only with text or plan id, ghost, no confirm dialog", () => {
  expect(text(view({}))).not.toContain("Discard draft");
  expect(text(view({ text: "x" }))).toContain("Discard draft");
  expect(text(view({ planId: "p1" }))).toContain("Discard draft");
  expect(text(view({ text: "x", phase: { kind: "sending" } }))).not.toContain("Discard draft");
  expect(text(view({ text: "x", phase: { kind: "confirm", what: "w", token: "t" } }))).not.toContain("Discard draft");
});

test("sheet: send hint and chord", () => {
  expect(sendHint("MacIntel")).toBe("⌘↵ to send");
  expect(sendHint("Linux x86_64")).toBe("Ctrl+↵ to send");
  expect(sendHint(undefined)).toBe("Ctrl+↵ to send");
  expect(isSendChord({ key: "Enter", metaKey: true, ctrlKey: false })).toBe(true);
  expect(isSendChord({ key: "Enter", metaKey: false, ctrlKey: true })).toBe(true);
  expect(isSendChord({ key: "Enter", metaKey: false, ctrlKey: false })).toBe(false);
  expect(isSendChord({ key: "a", metaKey: true, ctrlKey: false })).toBe(false);
});

const checked = (out: string, label: string) => out.match(new RegExp(`aria-checked="(true|false)"[^>]*>[^<]*${label}<`))?.[1];

test("run mode: two options, review selected by default, copy follows the selection", () => {
  expect(view({ text: "x" })).not.toContain('aria-label="Run mode"');
  expect(text(view({ text: "x" }))).not.toContain("Run autonomously");
  const rev = view({ text: "x", autonomyOption: true });
  expect(rev).toContain('aria-label="Run mode"');
  expect(checked(rev, "Review plan first")).toBe("true");
  expect(checked(rev, "Run autonomously")).toBe("false");
  expect((rev.match(/data-slot="toggle-group-item"/g) ?? []).length).toBe(2);
  expect(text(rev)).toContain("Review plan first");
  expect(text(rev)).toContain("Run autonomously");
  expect(text(rev)).toContain("Nothing is built until you approve it in your Inbox.");
  const auto = view({ text: "x", autonomyOption: true, autonomous: true });
  expect(checked(auto, "Run autonomously")).toBe("true");
  expect(checked(auto, "Review plan first")).toBe("false");
  expect(text(auto)).toContain(autonomousNote());
  expect(text(auto)).not.toContain("Nothing is built until you approve it");
  // a restored autonomous draft without the option offered is sent (and shown) as review
  const hidden = view({ text: "x", autonomous: true });
  expect(text(hidden)).toContain("Nothing is built until you approve it");
});

test("lifecycle: success resets the fields; the sheet shows Sent with View in Pipeline and Done", () => {
  const f = { text: "first", planId: "p1", autonomous: true, phase: { kind: "sending" } as const };
  const ok = settleSend(f, { ok: true, planId: "first" }, true);
  expect(ok.text).toBe("");
  expect(ok.planId).toBe("");
  expect(ok.autonomous).toBe(false);
  expect(ok.phase.kind).toBe("success");
  const out = view({ ...ok, hasPlanRole: true });
  expect(out).toContain('role="status"');
  expect(out).not.toContain("Dismiss");
  expect(out).not.toContain("<textarea");
  expect(text(out)).toContain("(first)");
  expect(text(out)).toContain("View in Pipeline");
  expect(out).toContain('href="#f/f1/board?stage=planning"');
  expect(sendBtn(out)).toBe("");
  expect(text(out)).not.toContain("Cancel");
  expect(text(out)).toContain("Done");
  // typing again clears a stale error or success
  const typed = afterTyping(ok.phase);
  expect(typed).toEqual({ kind: "editing" });
  const again = view({ text: "second", phase: typed });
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

test("AC-8 sending: Send aria-busy, Cancel disabled, fields disabled", () => {
  const out = view({ text: "x", phase: { kind: "sending" } });
  expect(sendBtn(out)).toContain('aria-busy="true"');
  expect(out).toMatch(/<textarea[^>]*disabled=""/);
  expect(out).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Cancel/);
});

test("AC-8 error: code + copy, text preserved, Try again", () => {
  const out = view({ text: "keep me", phase: { kind: "error", error: { code: "PLAN_EXISTS", message: "plan ask-x already exists" } } });
  expect(text(out)).toContain("Couldn't send. PLAN_EXISTS");
  expect(text(out)).toContain("already exists");
  expect(out).toContain(">keep me</textarea>");
  expect(sendBtn(out)).toContain("Try again");
  expect(out).toMatch(/role="alert"[^>]*data-note="bad"|data-note="bad"[^>]*role="alert"/);
  expect(out.indexOf("data-note=\"bad\"")).toBeLessThan(out.indexOf("<textarea"));
});

test("confirm: note keeps what; Back and Confirm and send sit in the footer", () => {
  const out = view({ text: "x", autonomyOption: true, autonomous: true, phase: { kind: "confirm", what: "run request x autonomously: agents will approve", token: "t" } });
  expect(text(out)).toContain("agents will approve");
  const footer = out.slice(out.indexOf("<footer"));
  expect(footer).toContain("Back");
  expect(footer).toContain("Confirm and send");
  expect(out.slice(0, out.indexOf("<footer"))).not.toContain("Confirm and send");
  expect(footer).not.toContain("Send request");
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

test("AC-10: n opens the sheet only when not typing and no dialog is open", () => {
  expect(newRequestKey("n", { typing: false, dialogOpen: false, mod: false })).toBe(true);
  expect(newRequestKey("n", { typing: true, dialogOpen: false, mod: false })).toBe(false);
  expect(newRequestKey("n", { typing: false, dialogOpen: true, mod: false })).toBe(false);
  expect(newRequestKey("n", { typing: false, dialogOpen: false, mod: true })).toBe(false);
  expect(newRequestKey("j", { typing: false, dialogOpen: false, mod: false })).toBe(false);
});

test("empty factory copy points at New request", () => {
  const out = text(html(<GetStartedPane controls={{ daemon: "running", killswitch: false }} />));
  expect(out).toContain("New request");
  expect(out).not.toContain("Ask your AI session");
});

test("autonomy: confirm and success copy", () => {
  const ok = view({ text: "x", phase: { kind: "success", planId: "hello", autonomous: true } });
  expect(text(ok)).toContain("It will run without approvals up to reversible");
  expect(view({ text: "x", autonomyOption: true, autonomous: true })).not.toContain("<select");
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
