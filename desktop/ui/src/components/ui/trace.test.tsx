import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./trace";

const row = (open: boolean) =>
  html(
    <Trace>
      <TraceCollapsible defaultOpen={open}>
        <TraceCollapsibleTrigger>
          <TraceLine status="running"><TraceIcon>i</TraceIcon><TraceTitle>Building</TraceTitle><TraceDescription>4m 30s</TraceDescription></TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>BODY</TraceCollapsibleContent>
      </TraceCollapsible>
      <TraceLine status="human"><TraceTitle>Ready to release</TraceTitle></TraceLine>
    </Trace>,
  );

test("Trace: slots, statuses, icon hidden from readers, running title shimmers", () => {
  const out = row(true);
  for (const s of ["trace", "trace-line", "trace-icon", "trace-title", "trace-description", "trace-collapsible-trigger"]) expect(out).toContain(`data-slot="${s}"`);
  expect(out).toContain('data-status="running"');
  expect(out).toContain('data-status="human"');
  expect(out).toMatch(/data-slot="trace-icon" aria-hidden="true"/);
  expect(out).toContain("data-[status=running]:*:data-[slot=trace-title]:shimmer");
  expect(out).toContain("data-[status=human]:text-human-ink");
  expect(out).not.toContain("opacity-60");
});

test("Trace: the trigger is a button with aria-expanded and a visible focus ring; closed content is not rendered", () => {
  const open = row(true);
  expect(open).toContain("focus-visible:outline-solid focus-visible:outline-2");
  expect(open).not.toContain("outline-none");
  expect(open).toMatch(/<button[^>]*aria-expanded="true"[^>]*data-slot="trace-collapsible-trigger"|<button[^>]*data-slot="trace-collapsible-trigger"[^>]*aria-expanded="true"/);
  expect(open).toContain("BODY");
  const closed = row(false);
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).not.toContain("BODY");
});

test("styles.css defines shimmer and shimmer-none, and stops the shimmer under reduced motion", async () => {
  const css = await Bun.file(new URL("../../styles.css", import.meta.url)).text();
  expect(css).toMatch(/@utility shimmer \{[\s\S]*?prefers-reduced-motion: reduce[\s\S]*?animation: none/);
  expect(css).toMatch(/@utility shimmer-none \{\s*--shimmer-image: none;/);
});
