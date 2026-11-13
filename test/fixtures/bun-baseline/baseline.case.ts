import { describe, expect, test } from "bun:test";

describe("a", () => {
  test("x", () => {
    expect(1).toBe(2);
  });

  test("y", () => {
    expect(1).toBe(1);
  });
});
