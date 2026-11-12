import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { cli, mkCtx } from "./helpers";
import { buildClaudeCodeInstallPlan, claudeCodeAdapter, evaluateClaudePreToolUse, roleSkill } from "../src/harness/adapters/claude-code";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "harness", "claude-code", name), "utf8")) as {
    tool_name: string;
    tool_input: { file_path?: string; command?: string };
    cwd?: string;
  };

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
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
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const s = statSync(abs);
      if (s.isDirectory()) walk(abs);
      else out.push(relative(root, abs));
    }
  };
  walk(root);
  return out.sort();
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const relPath of listFilesRecursive(root)) out[relPath] = readFileSync(join(root, relPath), "utf8");
  return out;
}

function claudeInstallTargets(root: string): string[] {
  const out = new Set<string>();
  for (const integration of claudeCodeAdapter.integrations) {
    for (const file of integration.files(root)) {
      if (file.path.endsWith(".json")) {
        const parsed = JSON.parse(file.content) as Record<string, unknown>;
        for (const [topKey, topVal] of Object.entries(parsed)) {
          if (topVal && typeof topVal === "object" && !Array.isArray(topVal)) {
            for (const childKey of Object.keys(topVal as Record<string, unknown>)) {
              out.add(`${file.path}#${topKey}.${childKey}`);
            }
            continue;
          }
          out.add(`${file.path}#${topKey}`);
        }
        continue;
      }
      out.add(file.path);
    }
  }
  return [...out].sort();
}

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

  test("H-3: EFK_HARNESS_ADAPTER=claude-code efk harness install --dry-run lists settings key paths and role agent files in snapshot", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "efk.yaml"), "roles:\n  - id: engineer\n  - id: reviewer\n");
    const before = snapshotTree(ctx.root);

    await withEnv({ EFK_HARNESS_ADAPTER: "claude-code" }, async () => {
      const res = await cli(ctx, "harness", "install", "--harness", "claude-code", "--dry-run");
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out)).toEqual({ harness: "claude-code", changed: 0, installs: 3 });
    });

    const listed = claudeInstallTargets(ctx.root).join("\n");
    const snapshot = readFileSync(join(import.meta.dir, "fixtures", "harness", "claude-code", "install-dry-run.snapshot"), "utf8").trim();
    expect(listed).toBe(snapshot);
    expect(snapshotTree(ctx.root)).toEqual(before);
  });

  test("H-4: guard mapping fixtures produce normalized event and exit code", () => {
    const blockedState = evaluateClaudePreToolUse(fixture("pretool-write-factory-state.json"));
    expect(blockedState).toEqual({ normalized: "write:.factory/state.json", exitCode: 2 });

    const allowedPr = evaluateClaudePreToolUse(fixture("pretool-write-pr-json.json"));
    expect(allowedPr).toEqual({ normalized: "write:.factory/artifacts/r1/pr.json", exitCode: 0 });

    const blockedWorktreeEfk = evaluateClaudePreToolUse(fixture("pretool-bash-efk-next-worktree.json"));
    expect(blockedWorktreeEfk).toEqual({ normalized: "bash:next:cd .worktrees/x && efk next --role engineer", exitCode: 2 });
  });

  test("H-6: generated approval-related text references efk pending", () => {
    const engineer = roleSkill("engineer");
    const reviewer = roleSkill("reviewer");
    const settings = JSON.parse(buildClaudeCodeInstallPlan(["engineer", "reviewer"])[0]!.content) as {
      hooks: { Notification: Array<{ hooks: Array<{ command: string }> }> };
    };

    expect(engineer).toContain("efk pending");
    expect(reviewer).toContain("efk pending");
    expect(settings.hooks.Notification[0]!.hooks[0]!.command).toBe("efk pending");
    expect(engineer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
    expect(reviewer).not.toMatch(/\befk\s+(approve|release|reject|unblock|unlock)\b/);
  });

  test("H-7: install then uninstall leaves target files byte-identical to before", async () => {
    const root = mkdtempSync(join(tmpdir(), "efk-claude-"));
    const ctx = mkCtx({ root });
    try {
      mkdirSync(join(root, ".factory"), { recursive: true });
      writeFileSync(join(root, ".factory", "efk.yaml"), "roles:\n  - id: engineer\n  - id: reviewer\n");
      const targetPaths = buildClaudeCodeInstallPlan(["engineer", "reviewer"]).map((f) => f.path);
      const before = snapshotTree(root);

      expect((await cli(ctx, "harness", "install", "--harness", "claude-code")).code).toBe(0);
      expect((await cli(ctx, "harness", "uninstall", "--harness", "claude-code")).code).toBe(0);

      const after = snapshotTree(root);
      for (const relPath of targetPaths) {
        expect(after[relPath] ?? null).toBe(before[relPath] ?? null);
      }

      const manifest = JSON.parse(after[".factory/harness.json"] ?? "{}") as { installs?: unknown[] };
      expect(Array.isArray(manifest.installs)).toBe(true);
      expect(manifest.installs).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
