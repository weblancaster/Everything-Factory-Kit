import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../commands/doctor";
import type { Capability, HarnessAdapter, HarnessFs, Integration, IntegrationFile } from "../types";

export type ClaudePreToolUsePayload = {
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    command?: string;
  };
  cwd?: string;
};

export type GuardDecision = {
  normalized: string;
  exitCode: 0 | 2;
};

const FORBIDDEN_FACTORY_ROOT = ".factory/";
const ALLOWED_ARTIFACTS_PREFIX = ".factory/artifacts/";

const ROLE_HINTS: Record<string, string> = {
  engineer: "tools: default",
  reviewer: "tools: Read, Grep, Glob",
};

const emptyFindings = (_root: string): Finding[] => [];

const normalizePath = (path: string): string => path.replaceAll("\\", "/").replace(/^\.\//, "");
const normalizeSpaces = (text: string): string => text.trim().replace(/\s+/g, " ");
const normalizeRole = (role: string): string => role.trim();

export function detectClaudeCode(env: NodeJS.ProcessEnv, _fs: HarnessFs): { signals: string[] } | null {
  return env.CLAUDECODE === "1" ? { signals: ["CLAUDECODE=1"] } : null;
}

const readRoleIds = (root: string): string[] => {
  const configPath = join(root, ".factory", "efk.yaml");
  if (!existsSync(configPath)) return [];
  const raw = Bun.YAML.parse(readFileSync(configPath, "utf8")) as { roles?: { id?: string }[] };
  const ids = (raw.roles ?? []).map((r) => (typeof r.id === "string" ? normalizeRole(r.id) : "")).filter(Boolean);
  return [...new Set(ids)].sort();
};

function settingsWithHooks(kind: "PreToolUse" | "Notification"): IntegrationFile {
  if (kind === "PreToolUse") {
    return {
      path: ".claude/settings.json",
      content: JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Write|Edit|MultiEdit|Bash",
              hooks: [{ type: "command", command: "efk harness guard" }],
            },
          ],
        },
      }, null, 2),
    };
  }

  return {
    path: ".claude/settings.json",
    content: JSON.stringify({
      hooks: {
        Notification: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: "efk pending" }],
          },
        ],
      },
    }, null, 2),
  };
}

export function roleSkill(role: string): string {
  const tools = ROLE_HINTS[role] ?? "tools: default";
  return [
    "---",
    `name: efk-${role}`,
    `description: EFK ${role} role capsule worker.`,
    tools,
    "---",
    "Follow the assigned capsule exactly.",
    "Never run approval verbs.",
    "Use `efk pending` to surface human decisions.",
    "",
  ].join("\n");
}

export function buildClaudeCodeInstallPlan(roles: string[]): IntegrationFile[] {
  const out: IntegrationFile[] = [
    {
      path: ".claude/settings.json",
      content: JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Write|Edit|MultiEdit|Bash",
              hooks: [{ type: "command", command: "efk harness guard" }],
            },
          ],
          Notification: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: "efk pending" }],
            },
          ],
        },
      }, null, 2),
    },
  ];

  for (const role of [...new Set(roles.map(normalizeRole))].filter(Boolean).sort()) {
    out.push({ path: `.claude/agents/efk-${role}.md`, content: roleSkill(role) });
  }
  return out;
}

const STATEFUL_EFK_VERB = /\b(?:efk|bun\s+src\/cli\.ts|bunx\s+efk)\s+(next|submit|approve|release|reject|roles\s+approve|workflows\s+approve|unblock|unlock)\b/;
const WORKTREE_HINT = /(^|\s|[;&])cd\s+[^;&]*\.worktrees\//;

export function evaluateClaudePreToolUse(payload: ClaudePreToolUsePayload): GuardDecision {
  const tool = payload.tool_name ?? "";

  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const filePath = normalizePath(payload.tool_input?.file_path ?? "");
    if (filePath.startsWith(ALLOWED_ARTIFACTS_PREFIX) && /\/pr\.json$/.test(filePath)) {
      return { normalized: `write:${filePath}`, exitCode: 0 };
    }
    if (filePath.startsWith(FORBIDDEN_FACTORY_ROOT)) {
      return { normalized: `write:${filePath}`, exitCode: 2 };
    }
    return { normalized: `write:${filePath || "unknown"}`, exitCode: 0 };
  }

  if (tool === "Bash") {
    const command = normalizeSpaces(payload.tool_input?.command ?? "");
    const cwd = normalizePath(payload.cwd ?? "");
    const inWorktree = cwd.includes("/.worktrees/") || cwd.startsWith(".worktrees/") || WORKTREE_HINT.test(command);
    const verb = STATEFUL_EFK_VERB.exec(command)?.[1] ?? "none";
    const normalized = `bash:${verb}:${command}`;
    if (inWorktree && verb !== "none") return { normalized, exitCode: 2 };
    return { normalized, exitCode: 0 };
  }

  return { normalized: `pass:${tool || "unknown"}`, exitCode: 0 };
}

const guardIntegration: Integration = {
  id: "claude-code-guard",
  capability: "guard",
  files: () => [settingsWithHooks("PreToolUse")],
  doctor: emptyFindings,
};

const roleSkillIntegration: Integration = {
  id: "claude-code-role-skill",
  capability: "role_skill",
  files: (root) => readRoleIds(root).map((role) => ({ path: `.claude/agents/efk-${role}.md`, content: roleSkill(role) })),
  doctor: emptyFindings,
};

const notifyIntegration: Integration = {
  id: "claude-code-notify",
  capability: "notify",
  files: () => [settingsWithHooks("Notification")],
  doctor: emptyFindings,
};

export const claudeCodeAdapter: HarnessAdapter = {
  id: "claude-code",
  detect: detectClaudeCode,
  capabilities: (): Capability[] => ["guard", "role_skill", "notify"],
  integrations: [guardIntegration, roleSkillIntegration, notifyIntegration],
};
