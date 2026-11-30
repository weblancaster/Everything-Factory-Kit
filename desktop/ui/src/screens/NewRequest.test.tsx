import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { NewRequestView, afterTyping, isSendChord, sendHint, settleSend, type NewRequestViewProps } from "./NewRequest";
import { GetStartedPane } from "./Inbox";
import { newRequestKey } from "@/inbox";
import { readDraft, writeDraft } from "@/draft";
import { previewPlannerLive } from "./plan/plan.fixtures";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const view = (p: Partial<NewRequestViewProps>) => html(<NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" portal={false} {...p} />);
const sendBtn = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*?(Send request|Try again)[\s\S]*?<\/button>/)?.[0] ?? "";

test("modal: centered dialog with every field present when empty; Send disabled", () => {
  const out = view({});
  expect(out).toContain("data-new-request-modal");
  expect(out).toContain('role="dialog"');
  expect(out).toContain('data-slot="dialog-content"');
  expect(out).not.toContain("data-slideover");
  expect(out).toContain('id="new-request-title"');
  expect(out).toContain("data-composer");
  expect(text(out)).toContain("New request Describe what you want built. The planner turns it into a plan.");
  expect(out).toMatch(/<label[^>]*for="new-request-text"[^>]*>Request</);
  expect(out).toMatch(/<textarea[^>]*data-default-focus[^>]*rows="8"/);
  expect(out).toContain("resize-y");
  expect(out).not.toContain('id="new-request-id"');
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
  expect(out).not.toContain('id="new-request-id"');
  const open = view({ text: "build a hello page", planId: "mine" });
  expect(open).toContain('placeholder="build-a-hello-page"');
  expect(text(open)).toContain("Leave empty to use build-a-hello-page");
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

test("no run mode: every request's plan waits for approval in the Inbox", () => {
  for (const out of [view({ text: "x" }), view({ text: "x", phase: { kind: "error", error: { code: "E", message: "m" } } })]) {
    expect(out).not.toContain('aria-label="Run mode"');
    expect(out).not.toContain("toggle-group");
    expect(text(out)).not.toContain("Run autonomously");
    expect(text(out)).toContain("You review and approve it in your Inbox");
    expect(text(out)).toContain("Nothing is built until you approve it.");
  }
});

test("lifecycle: success resets the fields; the sheet shows Sent with View on Board and Done", () => {
  const f = { text: "first", planId: "p1", phase: { kind: "sending" } as const };
  const ok = settleSend(f, { ok: true, planId: "first" });
  expect(ok.text).toBe("");
  expect(ok.planId).toBe("");
  expect(ok.phase.kind).toBe("success");
  const out = view({ ...ok, hasPlanRole: true });
  expect(out).toContain('role="status"');
  expect(out).not.toContain("Dismiss");
  expect(out).not.toContain("<textarea");
  expect(text(out)).toContain("(first)");
  expect(text(out)).toContain("View on Board");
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

test("lifecycle: error keeps text and plan id and stays editable", () => {
  const f = { text: "keep", planId: "p1", phase: { kind: "sending" } as const };
  const bad = settleSend(f, { ok: false, error: { code: "PLAN_EXISTS", message: "m" } });
  expect(bad).toMatchObject({ text: "keep", planId: "p1", phase: { kind: "error" } });
  const out = view({ ...bad, hasPlanRole: true });
  expect(out).not.toMatch(/<textarea[^>]*\sdisabled=""/);
  expect(out).toContain(">keep</textarea>");
  expect(sendBtn(out)).toContain("Try again");
  expect(afterTyping(bad.phase)).toEqual({ kind: "editing" });
});

test("AC-8 invalid: whitespace, over 64 KB, bad id show inline errors and disable Send", () => {
  expect(text(view({ text: "   ", touched: true }))).toContain("Describe what you want built.");
  const big = view({ text: "a".repeat(64 * 1024 + 1), touched: true });
  expect(text(big)).toContain("Too long (max 64 KB).");
  expect(sendBtn(big)).toContain('disabled=""');
  const id = view({ text: "x", planId: "a:b" });
  expect(id).toContain('id="new-request-id"');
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

test("AC-8 success: Sent note, View on Board (planning); daemon-stopped warning", () => {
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

test("success copy always points at the Inbox", () => {
  const ok = view({ text: "x", phase: { kind: "success", planId: "hello" } });
  expect(text(ok)).toContain("Its draft plan appears in your Inbox for approval.");
  expect(text(ok)).not.toContain("without approvals");
});

test("draft follows settleSend: success clears it, error keeps it", () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  const f = { text: "keep me", planId: "p1", phase: { kind: "sending" } as const };
  writeDraft("f1", f, store);
  const bad = settleSend(f, { ok: false, error: { code: "PLAN_EXISTS", message: "m" } });
  expect(bad).toMatchObject({ text: "keep me", planId: "p1" });
  writeDraft("f1", bad, store);
  expect(readDraft("f1", store)).toEqual({ text: "keep me", planId: "p1" });
  const ok = settleSend(f, { ok: true, planId: "p1" });
  expect(ok).toMatchObject({ text: "", planId: "" });
  writeDraft("f1", ok, store);
  expect(m.size).toBe(0);
});

test("after Send, the planner's own progress shows under the note", () => {
  const t = text(view({ phase: { kind: "success", planId: "x" }, planner: previewPlannerLive() }));
  expect(t).toContain("Planner");
  expect(t).toContain("Drafting the plan 4m 20s");
  expect(t).toContain("Check the draft");
  expect(text(view({ phase: { kind: "success", planId: "x" } }))).not.toContain("Drafting the plan");
});

test("polish: What happens next lists exactly 3 steps", () => {
  const out = view({});
  const ol = out.match(/<ol aria-label="What happens next"[\s\S]*?<\/ol>/)?.[0] ?? "";
  expect(ol).not.toBe("");
  expect((ol.match(/<li/g) ?? []).length).toBe(3);
  expect(text(ol)).toContain("1 Planner drafts a plan 2 You review and approve it in your Inbox 3 The factory builds it");
});

test("polish: Advanced is collapsed with an id hint when the plan id is empty", () => {
  const out = view({ text: "build a hello page" });
  expect(out).not.toContain('<input id="new-request-id"');
  expect(out).not.toContain('id="new-request-id"');
  const trigger = out.match(/<button[^>]*data-slot="collapsible-trigger"[\s\S]*?<\/button>/)?.[0] ?? "";
  expect(text(trigger)).toContain("Advanced");
  expect(text(trigger)).toContain("id: build-a-hello-page");
  expect(text(view({ text: "" }).match(/<button[^>]*data-slot="collapsible-trigger"[\s\S]*?<\/button>/)?.[0] ?? "")).not.toContain("id:");
});

test("polish: a bad plan id opens Advanced and shows the id error", () => {
  const out = view({ text: "x", planId: "Bad Id" });
  expect(out).toContain('id="new-request-id"');
  expect(out).toMatch(/<p id="new-request-id-error" role="alert"/);
});

test("polish: the footer shows the send hint in a kbd", () => {
  const out = view({ text: "x" });
  const kbd = out.match(/<kbd[^>]*>([^<]*)<\/kbd>/)?.[1];
  expect(kbd).toBe(sendHint().replace(" to send", ""));
  expect(text(out)).toContain("to send");
});

test("polish: success shows Request sent and the sentence naming the plan id", () => {
  const out = view({ phase: { kind: "success", planId: "add-a-healthz-endpoint" } });
  expect(text(out)).toContain("Request sent");
  expect(text(out)).toContain("(add-a-healthz-endpoint)");
});

test("modal: sending disables the Close button", () => {
  const out = view({ phase: { kind: "sending" } });
  expect(out).toMatch(/<button[^>]*aria-label="Close"[^>]*disabled=""/);
});

test("modal: without portal prop the markup is empty (production uses the portal)", () => {
  expect(html(<NewRequestView factoryId="f1" text="" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" />)).toBe("");
});
