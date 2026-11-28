import { expect, test } from "bun:test";
import { fmtDuration, spanMs } from "./time";

test("spanMs: RFC 3339 difference; null for missing, unparsable or negative", () => {
  expect(spanMs("2026-11-17T20:00:00Z", "2026-11-17T20:08:41Z")).toBe(521000);
  expect(spanMs(undefined, "2026-11-17T20:00:00Z")).toBeNull();
  expect(spanMs("2026-11-17T20:00:00Z", null)).toBeNull();
  expect(spanMs("nope", "2026-11-17T20:00:00Z")).toBeNull();
  expect(spanMs("2026-11-17T20:00:01Z", "2026-11-17T20:00:00Z")).toBeNull();
});

test("fmtDuration: seconds, minutes with padded seconds, hours with padded minutes, days with padded hours", () => {
  expect(fmtDuration(null)).toBe("");
  expect(fmtDuration(0)).toBe("0s");
  expect(fmtDuration(42_900)).toBe("42s");
  expect(fmtDuration(521_000)).toBe("8m 41s");
  expect(fmtDuration(60_000)).toBe("1m 00s");
  expect(fmtDuration(7_500_000)).toBe("2h 05m");
  expect(fmtDuration(86_399_000)).toBe("23h 59m");
  expect(fmtDuration(86_400_000)).toBe("1d 00h");
  expect(fmtDuration(907_260_000)).toBe("10d 12h");
});
