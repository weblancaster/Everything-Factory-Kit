import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { mkCtx } from "./helpers";
import { runHarnessGuardInput } from "../src/commands/harness";

describe("harness guard", () => {
  test("AC-6b: Artifact writes allowed after path normalization", () => {
    const ctx = mkCtx();
    const nestedCwd = join(ctx.root, "sub", "dir");

    const allowArtifact = runHarnessGuardInput(
      JSON.stringify({ action: "write", path: "../../.factory/artifacts/r1/pr.json", cwd: nestedCwd }),
      ctx,
      {},
    );
    expect(allowArtifact.code).toBe(0);
    expect(allowArtifact.stdout).toBe("");

    const allowResult = runHarnessGuardInput(
      JSON.stringify({ action: "write", path: "../../.factory/runs/r1/result.json", cwd: nestedCwd }),
      ctx,
      {},
    );
    expect(allowResult.code).toBe(0);
    expect(allowResult.stdout).toBe("");
  });

  test("AC-7: Guard denies .factory writes outside allowed artifact/result paths", () => {
    const ctx = mkCtx();
    const denied = runHarnessGuardInput(
      JSON.stringify({ action: "write", path: ".factory/state.json", cwd: ctx.root }),
      ctx,
      {},
    );
    expect(denied.code).toBe(2);
    const payload = JSON.parse(denied.stdout) as { decision: string; rule: string; reason: string };
    expect(payload.decision).toBe("deny");
    expect(payload.rule).toBe("factory-write");
    expect(payload.reason).toContain(".factory");
  });

  test("AC-8: Guard denies efk invocations in worktrees and allows root efk", () => {
    const ctx = mkCtx();
    const wt = join(ctx.root, ".worktrees", "x");

    const denyEfk = runHarnessGuardInput(JSON.stringify({ action: "exec", argv: ["efk", "next"], cwd: wt }), ctx, {});
    expect(denyEfk.code).toBe(2);
    expect(JSON.parse(denyEfk.stdout).rule).toBe("worktree-exec");

    const denyBun = runHarnessGuardInput(JSON.stringify({ action: "exec", argv: ["bun", "src/cli.ts", "next"], cwd: wt }), ctx, {});
    expect(denyBun.code).toBe(2);
    expect(JSON.parse(denyBun.stdout).rule).toBe("worktree-exec");

    const denyCdChain = runHarnessGuardInput(
      JSON.stringify({ action: "exec", argv: ["sh", "-lc", "cd .worktrees/x && efk next"], cwd: ctx.root }),
      ctx,
      {},
    );
    expect(denyCdChain.code).toBe(2);
    expect(JSON.parse(denyCdChain.stdout).rule).toBe("worktree-exec");

    const allowRoot = runHarnessGuardInput(JSON.stringify({ action: "exec", argv: ["efk", "next"], cwd: ctx.root }), ctx, {});
    expect(allowRoot.code).toBe(0);
    expect(allowRoot.stdout).toBe("");
  });

  test("AC-12-t3-guard: docs list harness guard command and flags", () => {
    const doc = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(doc).toContain("harness guard [--worktree-dir <rel>]");
    expect(doc).toContain("rule `invalid-input`");
  });

  test("AC-13: Guard contract for malformed input and stdout shape", () => {
    const ctx = mkCtx();

    const malformed = runHarnessGuardInput("not-json", ctx, {});
    expect(malformed.code).toBe(2);
    const malformedPayload = JSON.parse(malformed.stdout) as { decision: string; rule: string; reason: string };
    expect(malformedPayload).toEqual({
      decision: "deny",
      rule: "invalid-input",
      reason: "stdin must be valid JSON",
    });

    const deny = runHarnessGuardInput(
      JSON.stringify({ action: "write", path: ".factory/board.json", cwd: ctx.root }),
      ctx,
      {},
    );
    expect(deny.code).toBe(2);
    const lines = deny.stdout.split("\n").filter((x) => x.length > 0);
    expect(lines.length).toBe(1);
    const denyPayload = JSON.parse(lines[0]!) as { decision: string; rule: string; reason: string };
    expect(Object.keys(denyPayload).sort()).toEqual(["decision", "reason", "rule"]);
    expect(denyPayload.decision).toBe("deny");

    const allow = runHarnessGuardInput(
      JSON.stringify({ action: "write", path: "README.md", cwd: ctx.root }),
      ctx,
      {},
    );
    expect(allow.code).toBe(0);
    expect(allow.stdout).toBe("");
  });
});
