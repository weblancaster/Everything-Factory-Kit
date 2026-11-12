import { expect, test } from "bun:test";
import { TARGET_TRIPLES } from "../../scripts/prepare-sidecar";

test("AC-10: prepare-sidecar target map includes required OS/arch to Rust triples", () => {
  expect(TARGET_TRIPLES["darwin-arm64"]?.triple).toBe("aarch64-apple-darwin");
  expect(TARGET_TRIPLES["darwin-x64"]?.triple).toBe("x86_64-apple-darwin");
  expect(TARGET_TRIPLES["linux-x64"]?.triple).toBe("x86_64-unknown-linux-gnu");
  expect(TARGET_TRIPLES["linux-arm64"]?.triple).toBe("aarch64-unknown-linux-gnu");
  expect(TARGET_TRIPLES["windows-x64"]?.triple).toBe("x86_64-pc-windows-msvc");
});
