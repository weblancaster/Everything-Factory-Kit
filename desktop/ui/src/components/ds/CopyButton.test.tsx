import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { COPY_RESET_MS, CopyButton, nextAnnouncement } from "./CopyButton";

const visible = (s: string) => s.replace(/<span class="sr-only">[^<]*<\/span>/g, "").replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").trim();
const button = (s: string) => s.match(/<button[\s\S]*?<\/button>/)![0];

test("idle: visible text is Copy, accessible name names what it copies (AC-3)", () => {
  const out = html(<CopyButton text="efk init" what="command" />);
  expect(visible(button(out))).toBe("Copy");
  expect(button(out)).toContain('<span class="sr-only"> command</span>');
  expect(button(out)).toContain("lucide-copy");
  expect(button(out)).toContain('type="button"');
});

test("copied: Copied with a check icon in ok ink; the status announces it (AC-3, AC-5)", () => {
  const out = html(<CopyButton text="x" what="request" initialState="copied" />);
  expect(visible(button(out))).toBe("Copied");
  expect(button(out)).toContain("lucide-check");
  expect(button(out)).toContain("text-ok-ink");
  expect(out).toMatch(/<span role="status" class="sr-only">Copied<\/span>/);
});

test("failed: Couldn't copy with an alert icon in bad ink (AC-4)", () => {
  const out = html(<CopyButton text="x" initialState="failed" />);
  expect(visible(button(out))).toBe("Couldn't copy");
  expect(button(out)).toContain("lucide-circle-alert");
  expect(button(out)).toContain("text-bad-ink");
  expect(out).toMatch(/<span role="status" class="sr-only">Couldn&#x27;t copy. Select the text and copy it.<\/span>/);
});

test("idle status is empty and the reset is 2 s (AC-3, AC-5)", () => {
  expect(html(<CopyButton text="x" />)).toMatch(/<span role="status" class="sr-only"><\/span>/);
  expect(COPY_RESET_MS).toBe(2000);
});

test("a repeated outcome changes the status text so it is announced again (AC-5)", () => {
  const a = nextAnnouncement("", "copied");
  const b = nextAnnouncement(a, "copied");
  const c = nextAnnouncement(b, "copied");
  expect(a).toBe("Copied");
  expect(b).not.toBe(a);
  expect(b.trim()).toBe("Copied");
  expect(c).toBe(a);
  expect(nextAnnouncement("Copied", "failed")).toBe("Couldn't copy. Select the text and copy it.");
});

test("icons are decorative; aria name only adds the suffix while idle", () => {
  for (const st of ["idle", "copied", "failed"] as const) {
    const out = html(<CopyButton text="x" what="request" initialState={st} />);
    expect(out.match(/<svg[^>]*>/)![0]).toContain('aria-hidden="true"');
    expect(out.includes('<span class="sr-only"> request</span>')).toBe(st === "idle");
  }
});
