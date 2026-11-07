import { describe, expect, test } from "bun:test";
import { PAGE, STATUS_LABELS, animationDurationMs, stackedTokenY } from "../src/watch/page";

describe("watch page", () => {
  test("exports status labels map", () => {
    expect(STATUS_LABELS).toMatchObject({
      queued: "queued",
      claimed: "building",
      submitted: "checking",
      verified_pass: "passed checks",
      verified_fail: "failed checks",
      blocked: "needs you",
      blocked_founder: "needs you",
      released: "shipped",
    });
  });

  test("reduced motion yields zero animation duration", () => {
    expect(animationDurationMs(true, true)).toBe(0);
    expect(animationDurationMs(true, false)).toBe(900);
    expect(animationDurationMs(false, false)).toBe(0);
  });

  test("stacked tokens at same position get distinct y, 22px apart", () => {
    const y0 = stackedTokenY(160, 0, 2);
    const y1 = stackedTokenY(160, 1, 2);
    expect(y0).not.toBe(y1);
    expect(Math.abs(y1 - y0)).toBe(22);
  });

  test("page includes animation and ticker primitives", () => {
    expect(PAGE).toContain("getPointAtLength");
    expect(PAGE).toContain("900");
    expect(PAGE).toContain("fade-in");
    expect(PAGE).toContain("token-pulse");
    expect(PAGE).toContain("gate-glow");
    expect(PAGE).toContain("data-heart");
    expect(PAGE).toContain("Quiet for");
    expect(PAGE).toContain("slice(-3)");
  });

  test("token aria-label format is '<task_id>: <label>'", () => {
    expect(PAGE).toContain("var label = t.task_id + ': ' + meta.label;");
    expect(PAGE).toMatch(/aria-label=.*esc\(label\)/);
  });

  test("header includes Live exactly once", () => {
    const start = PAGE.indexOf("<header>");
    const end = PAGE.indexOf("</header>");
    const header = PAGE.slice(start, end);
    const count = (header.match(/>Live</g) || []).length;
    expect(count).toBe(1);
  });
});
