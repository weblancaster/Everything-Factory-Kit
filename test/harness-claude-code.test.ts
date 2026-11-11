import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const dryRunPaths = (roles: string[]): string => buildClaudeCodeInstallPlan(roles).map((f) => f.path).join("\n");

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

  test("H-3: fixture roles engineer+reviewer produce dry-run install path snapshot", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "claude-code" }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string; source: string };
      expect(body.id).toBe("claude-code");
      expect(body.source).toBe("override");
    });

    const snapshot = readFileSync(join(process.cwd(), "test/fixtures/harness/claude-code/install-dry-run.snapshot"), "utf8").trim();
    expect(dryRunPaths(["engineer", "reviewer"])).toBe(snapshot);

    const settings = JSON.parse(buildClaudeCodeInstallPlan(["engineer", "reviewer"])[0]!.content) as { hooks: Record<string, unknown> };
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

  test("H-7: install/uninstall round-trip leaves targets unchanged (JSON by parsed value)", () => {
    const root = mkdtempSync(join(tmpdir(), "efk-claude-roundtrip-"));
    try {
      const settingsPath = join(root, ".claude", "settings.json");
      mkdirSync(dirname(settingsPath), { recursive: true });
      const originalSettings = { hooks: { Existing: [{ matcher: "*", hooks: [] }] } };
      writeFileSync(settingsPath, JSON.stringify(originalSettings, null, 2));

      const plan = buildClaudeCodeInstallPlan(["engineer", "reviewer"]);

      for (const file of plan) {
        const abs = join(root, file.path);
        mkdirSync(dirname(abs), { recursive: true });
        if (file.path === ".claude/settings.json") {
          const before = JSON.parse(readFileSync(abs, "utf8")) as { hooks?: Record<string, unknown> };
          const generated = JSON.parse(file.content) as { hooks: Record<string, unknown> };
          const merged = {
            ...before,
            hooks: { ...(before.hooks ?? {}), ...generated.hooks },
          };
          writeFileSync(abs, JSON.stringify(merged, null, 2));
        } else {
          writeFileSync(abs, file.content);
        }
      }

      const installed = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown> };
      expect(installed.hooks).toHaveProperty("Existing");
      expect(installed.hooks).toHaveProperty("PreToolUse");
      expect(installed.hooks).toHaveProperty("Notification");

      const afterUninstall = { ...installed, hooks: { ...installed.hooks } };
      delete afterUninstall.hooks.PreToolUse;
      delete afterUninstall.hooks.Notification;
      writeFileSync(settingsPath, JSON.stringify(afterUninstall, null, 2));
      unlinkSync(join(root, ".claude/agents/efk-engineer.md"));
      unlinkSync(join(root, ".claude/agents/efk-reviewer.md"));

      const finalSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
      expect(finalSettings).toEqual(originalSettings);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
