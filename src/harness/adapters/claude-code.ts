export type DetectionSource = "env" | "none";

export type HarnessDetection = {
  id: "claude-code" | "none";
  source: DetectionSource;
  signals: string[];
};

export type IntegrationFile = { path: string; content: string };

export type GuardDecision = {
  normalized: string;
  exitCode: 0 | 2;
};

export type ClaudePreToolUsePayload = {
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    command?: string;
  };
  cwd?: string;
};

const FACTORY_ROOT = ".factory/";
const ARTIFACTS_PREFIX = ".factory/artifacts/";

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function detectClaudeCode(env: NodeJS.ProcessEnv): HarnessDetection {
  if (env.CLAUDECODE === "1") {
    return { id: "claude-code", source: "env", signals: ["CLAUDECODE=1"] };
  }
  return { id: "none", source: "none", signals: [] };
}

export function buildClaudeCodeInstallPlan(roles: string[]): IntegrationFile[] {
  const files: IntegrationFile[] = [
    {
      path: ".claude/settings.json",
      content: JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Write|Edit|MultiEdit|Bash",
                hooks: [{ type: "command", command: "efk harness guard" }],
              },
            ],
            Notification: [
              {
                matcher: "agent_needs_input|agent_completed|idle_prompt",
                hooks: [{ type: "command", command: "efk pending" }],
              },
            ],
          },
        },
        null,
        2,
      ),
    },
  ];

  for (const role of roles) {
    files.push({
      path: `.claude/agents/efk-${role}.md`,
      content: roleSkill(role),
    });
  }

  return files;
}

export function roleSkill(role: string): string {
  const reviewerTools = role === "reviewer" ? "\ntools: Read, Grep, Glob\n" : "\ntools: default\n";
  return `---\nname: efk-${role}\ndescription: EFK ${role} role capsule worker.${reviewerTools}---\nFollow the assigned capsule exactly.\nNever run approval verbs. Use \`efk pending\` to surface human decisions.\n`;
}

export function evaluateClaudePreToolUse(payload: ClaudePreToolUsePayload): GuardDecision {
  const tool = payload.tool_name ?? "";
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const filePath = normalizePath(payload.tool_input?.file_path ?? "");
    if (filePath.startsWith(ARTIFACTS_PREFIX) && filePath.endsWith("/pr.json")) {
      return { normalized: `write:${filePath}`, exitCode: 0 };
    }
    if (filePath.startsWith(FACTORY_ROOT)) {
      return { normalized: `write:${filePath}`, exitCode: 2 };
    }
  }

  if (tool === "Bash") {
    const command = payload.tool_input?.command ?? "";
    const cwd = normalizePath(payload.cwd ?? "");
    const inWorktree = cwd.includes(".worktrees/") || command.includes("cd .worktrees/") || command.includes("cd ./worktrees/");
    const touchesEfkState = /\befk\s+(next|submit|approve|release|reject|roles\s+approve|workflows\s+approve|unblock|unlock)\b/.test(command);
    if (inWorktree && touchesEfkState) {
      return { normalized: `bash:${command}`, exitCode: 2 };
    }
    return { normalized: `bash:${command}`, exitCode: 0 };
  }

  return { normalized: `pass:${tool || "unknown"}`, exitCode: 0 };
}

export const claudeCodeAdapter = {
  id: "claude-code",
  detect: detectClaudeCode,
  installPlan: buildClaudeCodeInstallPlan,
  guard: evaluateClaudePreToolUse,
};
