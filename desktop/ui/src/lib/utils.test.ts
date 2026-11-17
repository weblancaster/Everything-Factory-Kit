import { expect, test } from "bun:test";
import { cn } from "@/lib/utils";

test("cn joins and dedupes conflicting utilities", () => {
  expect(cn("px-2", false && "hidden", "px-4", { "text-ink": true })).toBe("px-4 text-ink");
});
