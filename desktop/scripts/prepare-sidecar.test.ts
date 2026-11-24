import { expect, test } from "bun:test";
import { TARGET_TRIPLES, currentTargetKey, sidecarBuildCommand } from "./prepare-sidecar";

test("AC-10: prepare-sidecar target map includes required OS/arch to Rust triples", () => {
  expect(TARGET_TRIPLES["darwin-arm64"]?.triple).toBe("aarch64-apple-darwin");
  expect(TARGET_TRIPLES["darwin-amd64"]?.triple).toBe("x86_64-apple-darwin");
  expect(TARGET_TRIPLES["linux-amd64"]?.triple).toBe("x86_64-unknown-linux-gnu");
  expect(TARGET_TRIPLES["linux-arm64"]?.triple).toBe("aarch64-unknown-linux-gnu");
  expect(TARGET_TRIPLES["windows-amd64"]?.triple).toBe("x86_64-pc-windows-msvc");
});

test("currentTargetKey maps Node platform/arch to Go's GOOS-GOARCH key", () => {
  expect(currentTargetKey("linux", "x64")).toBe("linux-amd64");
  expect(currentTargetKey("linux", "arm64")).toBe("linux-arm64");
  expect(currentTargetKey("darwin", "x64")).toBe("darwin-amd64");
  expect(currentTargetKey("darwin", "arm64")).toBe("darwin-arm64");
  expect(currentTargetKey("win32", "x64")).toBe("windows-amd64");
  // Every key it can return for a supported host has a TARGET_TRIPLES entry.
  for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["darwin", "arm64"], ["win32", "x64"]] as const) {
    expect(TARGET_TRIPLES[currentTargetKey(platform, arch)]).toBeDefined();
  }
});

test("currentTargetKey passes an unknown platform or arch through, so it has no TARGET_TRIPLES entry", () => {
  expect(currentTargetKey("freebsd", "ia32")).toBe("freebsd-ia32");
  expect(currentTargetKey("freebsd", "x64")).toBe("freebsd-amd64");
  expect(TARGET_TRIPLES[currentTargetKey("freebsd", "ia32")]).toBeUndefined();
  expect(TARGET_TRIPLES[currentTargetKey("linux", "riscv64")]).toBeUndefined();
});

test("prepare-sidecar rebuilds dist/efk-<key> from ./cmd/efk for the host target", () => {
  const { cmd, env } = sidecarBuildCommand("darwin-arm64", "");
  expect(cmd.slice(0, 2)).toEqual(["go", "build"]);
  expect(cmd).toContain("dist/efk-darwin-arm64");
  expect(cmd.at(-1)).toBe("./cmd/efk");
  expect(env).toEqual({ CGO_ENABLED: "0", GOOS: "", GOARCH: "" });
});
