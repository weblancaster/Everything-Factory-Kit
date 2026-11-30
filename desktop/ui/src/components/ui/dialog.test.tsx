import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup as html } from "react-dom/server";
import { scanFile } from "@/ds/drift";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";

const view = (showCloseButton?: boolean) =>
  html(
    <Dialog open>
      <DialogContent portal={false} showCloseButton={showCloseButton}>
        <DialogTitle>New request</DialogTitle>
        <DialogDescription>Describe it</DialogDescription>
      </DialogContent>
    </Dialog>,
  );

test("dialog renders role, slots, title and Close button without a portal", () => {
  const out = view();
  expect(out).toContain('role="dialog"');
  expect(out).toContain('data-slot="dialog-content"');
  expect(out).toContain('data-slot="dialog-overlay"');
  expect(out).toMatch(/data-slot="dialog-title"[^>]*>New request</);
  expect(out).toContain('aria-label="Close"');
});

test("showCloseButton={false} removes the Close button", () => {
  expect(view(false)).not.toContain('aria-label="Close"');
});

test("dialog.tsx uses tokens only", () => {
  const src = readFileSync(join(import.meta.dir, "dialog.tsx"), "utf8");
  expect(scanFile("components/ui/dialog.tsx", src, { reducedMotionOk: true })).toEqual([]);
  expect(src).not.toMatch(/bg-black|text-white/);
});
