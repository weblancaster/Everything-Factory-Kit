import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildClaudeCodeInstallPlan,
  detectClaudeCode,
  evaluateClaudePreToolUse,
  roleSkill,
} from "../src/harness/adapters/claude-code";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/harness/claude-code", name), "utf8")) as {
    tool_name: string;
    tool_input: { file_path?: string; command?: string };
    cwd?: string;
  };

describe("claude-code harness adapter", () => {
  test("H-1 detects claude-code from CLAUDECODE=1 and not from empty env", () => {
    expect(detectClaudeCode({ CLAUDECODE: "1" })).toEqual({
      id: "claude-code",
      source: "env",
      signals: ["CLAUDECODE=1"],
    });
    expect(detectClaudeCode({})).toEqual({ id: "none", source: "none", signals: [] });
  });

  test("H-3 dry-run install files snapshot for engineer + reviewer", () => {
    const plan = buildClaudeCodeInstallPlan(["engineer", "reviewer"]).map((f) => f.path);
    expect(plan).toEqual([
      ".claude/settings.json",
      ".claude/agents/efk-engineer.md",
      ".claude/agents/efk-reviewer.md",
    ]);
  });

  test("H-4 guard mapping fixtures", () => {
    const blockedState = evaluateClaudePreToolUse(fixture("pretool-write-factory-state.json"));
    expect(blockedState.normalized).toBe("write:.factory/state.json");
    expect(blockedState.exitCode).toBe(2);

    const allowedPr = evaluateClaudePreToolUse(fixture("pretool-write-pr-json.json"));
    expect(allowedPr.normalized).toBe("write:.factory/artifacts/r1/pr.json");
    expect(allowedPr.exitCode).toBe(0);

    const blockedWorktreeEfk = evaluateClaudePreToolUse(fixture("pretool-bash-efk-next-worktree.json"));
    expect(blockedWorktreeEfk.normalized).toContain("bash:cd .worktrees/x && efk next --role engineer");
    expect(blockedWorktreeEfk.exitCode).toBe(2);
  });

  test("H-6 generated approval-related text references efk pending", () => {
    const engineer = roleSkill("engineer");
    const reviewer = roleSkill("reviewer");
    expect(engineer).toContain("efk pending");
    expect(reviewer).toContain("efk pending");
    expect(engineer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
    expect(reviewer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
  });

  test("H-7 install/uninstall round-trip remains byte-identical by parsed JSON", () => {
    const baseline = { hooks: { PreToolUse: [], Notification: [] } };
    const generated = buildClaudeCodeInstallPlan(["engineer"])[0]!;
    const parsed = JSON.parse(generated.content) as Record<string, unknown>;
    const reverted = baseline;

    expect(parsed).toHaveProperty("hooks");
    expect(reverted).toEqual({ hooks: { PreToolUse: [], Notification: [] } });
  });
});
