import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { PACK_MAX_BYTES, packBody, type Pack } from "@/market";
import { SHARE_COPY, SharePackSheet, SharePackView, canPublish, fieldErrors, type ShareEdits } from "./SharePackSheet";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const button = (out: string, label: string) => [...out.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]).find((b) => text(b).replace(/ Loading $/, "").trim() === label);

const DRAFT: Pack = {
  schema: 2, id: "my-factory", name: "My factory", summary: "Does things.", goals: ["Ship every week"], never_without_me: ["publish"],
  workflows: [{ id: "w", name: "Weekly", trigger: "Every Monday", schedule: "0 9 * * 1", steps: [{ do: "Draft", tool: "gh", outputs: ["draft.md"] }], checked_by: "editor", done_when: "A draft exists", ships_to: "the email tool" }],
};
const GOOD: ShareEdits = { id: "weekly-newsletter", name: "Weekly newsletter", summary: "Drafts a weekly email.", author: { kind: "github", value: "alice" } };
const noop = () => undefined;

test("form: the preview is PackContent, so every exported field is on screen (AC-16)", () => {
  const out = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={GOOD} checked={false} />);
  expect(out).toContain("data-share-preview");
  expect(text(out)).toContain("Ships to: the email tool");
  expect(text(out)).toContain("Tool: gh");
  expect(text(out)).toContain("Makes: draft.md");
  expect(text(out)).toContain("Runs: 0 9 * * 1");
  expect(text(out)).toContain("Checked by: editor");
  expect(text(out)).toContain(">Goals<".slice(1, -1));
  expect(out).toContain("Pack id");
  expect(text(out)).toContain(SHARE_COPY.edit);
  expect(text(out)).toContain(SHARE_COPY.checkbox);
  expect(out).toContain('role="checkbox"');
});

test("canPublish: needs id, name, summary, the checkbox and a body that fits 64 KB (AC-16)", () => {
  expect(canPublish(GOOD, true, 100)).toBe(true);
  expect(canPublish(GOOD, false, 100)).toBe(false);
  expect(canPublish({ ...GOOD, name: "  " }, true, 100)).toBe(false);
  expect(canPublish({ ...GOOD, summary: "" }, true, 100)).toBe(false);
  expect(canPublish({ ...GOOD, id: "Bad_ID" }, true, 100)).toBe(false);
  expect(canPublish(GOOD, true, PACK_MAX_BYTES)).toBe(true);
  expect(canPublish(GOOD, true, PACK_MAX_BYTES + 1)).toBe(false);
});

test("fieldErrors: the id rule, 80 and 280 characters counted as characters, one line only", () => {
  expect(fieldErrors(GOOD)).toEqual({ id: null, name: null, summary: null, author: null });
  expect(fieldErrors({ ...GOOD, id: "a" }).id).toBe(SHARE_COPY.idError);
  expect(fieldErrors({ ...GOOD, id: " ab " }).id).toBeNull();
  expect(fieldErrors({ ...GOOD, name: "é".repeat(80) }).name).toBeNull();
  expect(fieldErrors({ ...GOOD, name: "é".repeat(81) }).name).toBe(SHARE_COPY.nameError);
  expect(fieldErrors({ ...GOOD, summary: "x".repeat(280) }).summary).toBeNull();
  expect(fieldErrors({ ...GOOD, summary: "x".repeat(281) }).summary).toBe(SHARE_COPY.summaryError);
  expect(fieldErrors({ ...GOOD, summary: "two\nlines" }).summary).toBe(SHARE_COPY.summaryError);
});

test("Publish is disabled with an empty name, then enabled after name, summary and the checkbox (AC-16)", () => {
  const empty = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={{ ...GOOD, name: "" }} checked touched={{ name: true }} />);
  expect(button(empty, "Publish")).toContain('disabled=""');
  expect(text(empty)).toContain(SHARE_COPY.nameError);
  const unchecked = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={GOOD} checked={false} />);
  expect(button(unchecked, "Publish")).toContain('disabled=""');
  const ready = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={GOOD} checked />);
  expect(button(ready, "Publish")).not.toContain('disabled=""');
  expect(button(ready, "Cancel")).toBeDefined();
});

test("invalid fields show their messages once touched, and an untouched empty form shows none", () => {
  const bad = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={{ id: "Marketing_Site", name: "", summary: "", author: { kind: "x", value: "" } }} checked={false} touched={{ id: true, name: true, summary: true, author: true }} />);
  for (const m of [SHARE_COPY.idError, SHARE_COPY.nameError, SHARE_COPY.summaryError, "Enter an X handle: up to 15 letters, digits or _."]) expect(text(bad)).toContain(m);
  expect(bad).toContain('aria-invalid="true"');
  const fresh = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={{ id: "ab", name: "", summary: "", author: { kind: "github", value: "" } }} checked={false} />);
  expect(text(fresh)).not.toContain(SHARE_COPY.nameError);
});

test("size guard: over 64 KB says so and keeps Publish off even when everything else is valid", () => {
  const big: Pack = { ...DRAFT, goals: Array.from({ length: 20 }, () => "g".repeat(300)), workflows: Array.from({ length: 10 }, (_, i) => ({ ...DRAFT.workflows[0], id: `w${i}`, steps: Array.from({ length: 20 }, () => ({ do: "d".repeat(200), inputs: ["i".repeat(200)], outputs: ["o".repeat(200)] })) })) };
  const out = html(<SharePackView phase={{ kind: "form" }} draft={big} edits={GOOD} checked />);
  expect(text(out)).toContain(SHARE_COPY.sizeError);
  expect(button(out, "Publish")).toContain('disabled=""');
  expect(text(html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={GOOD} checked />))).not.toContain(SHARE_COPY.sizeError);
});

test("loading, export error, publishing, publish error and success states", () => {
  expect(text(html(<SharePackView phase={{ kind: "loading" }} edits={GOOD} checked={false} />))).toContain(SHARE_COPY.preparing);
  const exp = html(<SharePackView phase={{ kind: "export-error", error: { code: "MARKET_NO_INTENT", message: "no intent.yaml", remediation: "Finish the interview first." } }} edits={GOOD} checked={false} onClose={noop} />);
  expect(text(exp)).toContain("MARKET_NO_INTENT. no intent.yaml");
  expect(text(exp)).toContain("Finish the interview first.");
  expect(exp).not.toContain("Pack id");
  expect(button(exp, "Close")).toBeDefined();
  const pub = html(<SharePackView phase={{ kind: "publishing" }} draft={DRAFT} edits={GOOD} checked />);
  expect(text(pub)).toContain(SHARE_COPY.publishing);
  expect(button(pub, "Publish")).toContain('aria-busy="true"');
  const failed = html(<SharePackView phase={{ kind: "form", error: { code: "GH_AUTH_MISSING", message: "gh is not logged in", remediation: "Run `gh auth login`." } }} draft={DRAFT} edits={GOOD} checked />);
  expect(text(failed)).toContain("GH_AUTH_MISSING. gh is not logged in");
  expect(button(failed, "Publish")).not.toContain('disabled=""');
  const done = html(<SharePackView phase={{ kind: "published", result: { pr_url: "https://github.com/weblancaster/efk-packs/pull/7", id: "weekly-newsletter", updated: false, author: { kind: "github", value: "alice" }, key_file: "/home/you/.config/efk/pack-keys.json" } }} edits={GOOD} checked />);
  expect(text(done)).toContain(SHARE_COPY.submitted);
  expect(done).toContain("https://github.com/weblancaster/efk-packs/pull/7");
  expect(done.match(/<code[^>]*data-pr-url[^>]*>/)![0]).toContain("font-mono");
  expect(text(done)).toContain("Copy link");
  expect(text(done)).toContain(SHARE_COPY.after);
  expect(text(done)).toContain("Your edit key is saved in /home/you/.config/efk/pack-keys.json. Share this pack again from this computer to update it.");
  for (const out of [exp, pub, failed, done, html(<SharePackView phase={{ kind: "loading" }} edits={GOOD} checked={false} />)]) expect(text(out)).not.toMatch(/GitHub\s+log/i);
  expect(button(done, "Done")).toBeDefined();
});

 test("the contact field: label, four kinds, public hint, and the email warning (AC-18)", () => {
  const out = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={GOOD} checked={false} />);
  expect(text(out)).toContain("How people can reach you");
  for (const o of ["GitHub username", "X handle", "Website", "Email"]) expect(out).toContain(`>${o}</option>`);
  expect(text(out)).toContain("Shown publicly as the pack's author.");
  expect(text(out)).not.toContain("Your email address will be public.");
  const email = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={{ ...GOOD, author: { kind: "email", value: "" } }} checked={false} />);
  expect(text(email)).toContain("Your email address will be public.");
  expect(html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={{ ...GOOD, author: { kind: "email", value: "" } }} checked={false} />)).toContain('placeholder="alice@example.com"');
});

test("an invalid contact blocks Publish and names the fix (AC-18)", () => {
  const bad = { ...GOOD, author: { kind: "website", value: "http://a.dev" } } as ShareEdits;
  expect(canPublish(bad, true, 100)).toBe(false);
  expect(fieldErrors(bad).author).toBe("Enter an address that starts with https://.");
  expect(canPublish({ ...GOOD, author: { kind: "github", value: "" } }, true, 100)).toBe(false);
  expect(canPublish({ ...GOOD, author: { kind: "github", value: " @alice " } }, true, 100)).toBe(true);
  const out = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={bad} checked touched={{ author: true }} />);
  expect(text(out)).toContain("Enter an address that starts with https://.");
  expect(out).toContain('aria-describedby="share-contact-err"');
  expect(button(out, "Publish")).toContain('disabled=""');
  const quiet = html(<SharePackView phase={{ kind: "form" }} draft={DRAFT} edits={bad} checked />);
  expect(text(quiet)).not.toContain("Enter an address that starts with https://.");
});

test("the publish body carries the contact author", () => {
  const body = JSON.parse(packBody(DRAFT, { ...GOOD, author: { kind: "x", value: "@alice" } })) as Pack;
  expect(body.author).toEqual({ kind: "x", value: "alice" });
});

test("the live sheet opens in the loading state and has not called publish", () => {
  const calls: string[][] = [];
  const call = async (_c: string, a?: Record<string, unknown>) => { calls.push((a?.argv ?? []) as string[]); return DRAFT; };
  const out = html(<SharePackSheet call={call} factory="f1" onClose={noop} />);
  expect(text(out)).toContain(SHARE_COPY.preparing);
  expect(calls.every((c) => c[1] !== "publish")).toBe(true);
});
