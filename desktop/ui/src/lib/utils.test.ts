import { expect, test } from "bun:test";
import { cn } from "@/lib/utils";

test("cn joins and dedupes conflicting utilities", () => {
  expect(cn("px-2", false && "hidden", "px-4", { "text-ink": true })).toBe("px-4 text-ink");
});

test("cn keeps EFK type sizes alongside text colours", () => {
  expect(cn("text-display text-ink")).toBe("text-display text-ink");
  expect(cn("text-label text-body")).toBe("text-body");
  expect(cn("rounded-pill rounded-lg")).toBe("rounded-lg");
});
