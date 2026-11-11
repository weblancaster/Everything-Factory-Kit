import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessAdapter, HarnessFs, IntegrationFile } from "../types";

const normalizeRole = (roleId: string) => roleId.trim().toLowerCase();

const APPROVALS_PATH = ".hermes/skills/efk-approvals/SKILL.md";

export function detectHermes(env: NodeJS.ProcessEnv, _fs: HarnessFs): { signals: string[] } | null {
  const home = env.HERMES_HOME?.trim();
  if (!home) return null;
  return { signals: [`HERMES_HOME=${home}`] };
}

export function hermesRoleSkillPath(roleId: string): string {
  return `.hermes/skills/efk-${normalizeRole(roleId)}/SKILL.md`;
}

export function buildHermesRoleSkill(roleId: string): string {
  const role = normalizeRole(roleId);
  return [
    `# efk-${role}`,
    "",
    `You are the EFK ${role} role running inside Hermes.`,
    "Read the capsule first, keep scope to that task, and write only the requested artifacts.",
  ].join("\n");
}

export const HERMES_APPROVALS_SKILL = [
  "# efk-approvals",
  "",
  "When a decision needs human approval:",
  "1) Run `efk pending --json`.",
  "2) Show each item's `id` and `summary` and ask about that one item only.",
  "3) If the human approves, run the exact command from pending with `--confirm` and pass the human's exact typed words to `--quote`.",
  "4) Never pass a choice label alone (like 'yes') when the human typed more words.",
  "5) If the human rejects, run the item's reject command with the exact quote and rejection reason.",
].join("\n");

const readRoleIds = (root: string): string[] => {
  const configPath = join(root, ".factory", "efk.yaml");
  if (!existsSync(configPath)) return [];
  const raw = Bun.YAML.parse(readFileSync(configPath, "utf8")) as { roles?: { id?: string }[] };
  const ids = (raw.roles ?? []).map((r) => (typeof r.id === "string" ? normalizeRole(r.id) : "")).filter(Boolean);
  return [...new Set(ids)].sort();
};

const roleSkillFiles = (root: string): IntegrationFile[] =>
  readRoleIds(root).map((roleId) => ({ path: hermesRoleSkillPath(roleId), content: buildHermesRoleSkill(roleId) }));

export const hermesAdapter: HarnessAdapter = {
  id: "hermes",
  detect: detectHermes,
  capabilities: () => ["role_skill", "ask", "model_env"],
  integrations: [
    {
      id: "hermes-role-skills",
      capability: "role_skill",
      files: roleSkillFiles,
      doctor: () => [],
    },
    {
      id: "hermes-approvals-skill",
      capability: "ask",
      files: () => [{ path: APPROVALS_PATH, content: HERMES_APPROVALS_SKILL }],
      doctor: () => [],
    },
  ],
};

export function buildHermesInstallFiles(roleIds: readonly string[]): IntegrationFile[] {
  const roleFiles = [...new Set(roleIds.map(normalizeRole))]
    .filter(Boolean)
    .sort()
    .map((roleId) => ({ path: hermesRoleSkillPath(roleId), content: buildHermesRoleSkill(roleId) }));
  return [...roleFiles, { path: APPROVALS_PATH, content: HERMES_APPROVALS_SKILL }];
}
