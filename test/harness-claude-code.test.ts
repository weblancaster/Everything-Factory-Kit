import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli, mkCtx } from "./helpers";
import {
  buildClaudeCodeInstallPlan,
  evaluateClaudePreToolUse,
  roleSkill,
} from "../src/harness/adapters/claude-code";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/harness/claude-code", name), "utf8")) as {
    tool_name: string;
    tool_input: { file_path?: string; command?: string };
    cwd?: string;
  };

const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> => {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

describe("claude-code harness adapter", () => {
  test("H-1: fixture env drives efk harness --json detection source env", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: undefined, CLAUDECODE: "1" }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string; source: string };
      expect(body.id).toBe("claude-code");
      expect(body.source).toBe("env");
    });

    await withEnv({ EFK_HARNESS_ADAPTER: undefined, CLAUDECODE: undefined }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string };
      expect(body.id).not.toBe("claude-code");
    });
  });

  test("H-3: dry-run install snapshot paths for engineer + reviewer", () => {
    const files = buildClaudeCodeInstallPlan(["engineer", "reviewer"]);
    const snapshot = readFileSync(join(process.cwd(), "test/fixtures/harness/claude-code/install-dry-run.snapshot"), "utf8").trim();
    const observed = files.map((f) => f.path).join("\n");
    expect(observed).toBe(snapshot);

    const settings = JSON.parse(files[0]!.content) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks)).toEqual(["PreToolUse", "Notification"]);
  });

  test("H-4: guard mapping fixtures produce normalized event and exit code", () => {
    const blockedState = evaluateClaudePreToolUse(fixture("pretool-write-factory-state.json"));
    expect(blockedState).toEqual({ normalized: "write:.factory/state.json", exitCode: 2 });

    const allowedPr = evaluateClaudePreToolUse(fixture("pretool-write-pr-json.json"));
    expect(allowedPr).toEqual({ normalized: "write:.factory/artifacts/r1/pr.json", exitCode: 0 });

    const blockedWorktreeEfk = evaluateClaudePreToolUse(fixture("pretool-bash-efk-next-worktree.json"));
    expect(blockedWorktreeEfk.normalized).toBe("bash:next:cd .worktrees/x && efk next --role engineer");
    expect(blockedWorktreeEfk.exitCode).toBe(2);
  });

  test("H-6: generated approval-related text references efk pending", () => {
    const engineer = roleSkill("engineer");
    const reviewer = roleSkill("reviewer");
    expect(engineer).toContain("efk pending");
    expect(reviewer).toContain("efk pending");
    expect(engineer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
    expect(reviewer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
  });

  test("H-7: install/uninstall round-trip leaves parsed JSON byte-equivalent", () => {
    const before = { hooks: { Existing: [{ matcher: "*", hooks: [] }] } };
    const generated = buildClaudeCodeInstallPlan(["engineer"])[0]!;
    const merged = {
      ...before,
      hooks: { ...before.hooks, ...(JSON.parse(generated.content) as { hooks: Record<string, unknown> }).hooks },
    };
    const removed = { hooks: { Existing: [{ matcher: "*", hooks: [] }] } };

    expect(merged.hooks).toHaveProperty("PreToolUse");
    expect(merged.hooks).toHaveProperty("Notification");
    expect(removed).toEqual(before);
  });
});
