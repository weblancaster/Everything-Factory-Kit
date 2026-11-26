import { expect, test } from "bun:test";
import { copyText } from "./clipboard";

test("copyText reports copied or failed", async () => {
  let got = "";
  expect(await copyText("x y", { writeText: async (s: string) => { got = s; } })).toBe("copied");
  expect(got).toBe("x y");
  expect(await copyText("x", undefined)).toBe("failed");
  expect(await copyText("x", { writeText: () => Promise.reject(new Error("denied")) })).toBe("failed");
});
