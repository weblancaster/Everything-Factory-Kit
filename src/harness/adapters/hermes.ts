export type Detection = {
  id: "hermes";
  source: "env";
  signals: string[];
};

export type HarnessCapability = "ask" | "model_env" | "role_skill";

export type HarnessFile = {
  path: string;
  content: string;
};

export type HermesAdapter = {
  id: "hermes";
  detect: (env: NodeJS.ProcessEnv) => Detection | null;
  capabilities: () => HarnessCapability[];
  modelEnv: () => string[];
  roleSkillFile: (roleId: string) => HarnessFile;
  approvalsSkillFile: () => HarnessFile;
};

const normalizeRole = (roleId: string) => roleId.trim().toLowerCase();

export function detectHermes(env: NodeJS.ProcessEnv): Detection | null {
  const home = env.HERMES_HOME?.trim();
  if (!home) return null;
  return { id: "hermes", source: "env", signals: [`HERMES_HOME=${home}`] };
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

export const hermesAdapter: HermesAdapter = {
  id: "hermes",
  detect: detectHermes,
  capabilities: () => ["role_skill", "ask", "model_env"],
  modelEnv: () => ["HERMES_INFERENCE_MODEL"],
  roleSkillFile: (roleId) => ({ path: hermesRoleSkillPath(roleId), content: buildHermesRoleSkill(roleId) }),
  approvalsSkillFile: () => ({ path: ".hermes/skills/efk-approvals/SKILL.md", content: HERMES_APPROVALS_SKILL }),
};

export function buildHermesInstallFiles(roleIds: readonly string[]): HarnessFile[] {
  const roleFiles = [...new Set(roleIds.map(normalizeRole))]
    .filter(Boolean)
    .sort()
    .map((roleId) => hermesAdapter.roleSkillFile(roleId));
  return [...roleFiles, hermesAdapter.approvalsSkillFile()];
}
