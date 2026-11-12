import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { EfkError } from "../errors";
import { parseYaml, loadConfig, type Config, type TierRule } from "../config";
import { configFile, type Ctx } from "../ctx";
import { readEvents } from "../events";
import { replay, type Board } from "../replay";
import { mutate } from "../state";
import { assertConfirm, humanApprovalProof, humanChallenge, type ApprovalProof } from "../challenge";
import { validateDraft } from "./validate";
import { writeFactoryConfig } from "./init";

export type DiffList = {
  added: string[];
  removed: string[];
  changed: string[];
};

export type ApplyChanges = {
  roles: DiffList;
  checks: DiffList;
  adapters: DiffList;
  approval?: { from: string; to: string };
  tiers?: { from: TierRule[]; to: TierRule[] };
  release?: { from: string; to: string };
  cancel?: { from: string; to: string };
  plan_review?: { from: unknown; to: unknown };
  budgets?: { from: unknown; to: unknown };
};

export type ApplyOpts = {
  byChat?: boolean;
  quote?: string;
  confirm?: string;
};

/** Compute SHA256 over draft bytes concatenated with every referenced check file's bytes. */
export function computeDraftHash(draftPath: string): { fullSha: string; token: string } {
  const draftBytes = readFileSync(draftPath);
  const raw = parseYaml(draftBytes.toString("utf8"), draftPath) as Record<string, unknown>;
  const hash = createHash("sha256");
  hash.update(draftBytes);

  const checks = Array.isArray(raw.checks) ? raw.checks : [];
  for (const c of checks) {
    if (typeof c === "object" && c !== null && typeof (c as { file?: unknown }).file === "string") {
      const filePath = resolve(dirname(draftPath), (c as { file: string }).file);
      hash.update(readFileSync(filePath));
    }
  }
  const fullSha = hash.digest("hex");
  const token = fullSha.slice(0, 8);
  return { fullSha, token };
}

/** Compute the preview changes between current config and draft config. */
export function diffDraft(current: Config, draftCfg: Config, ctx: Ctx, draftDir: string): ApplyChanges {
  // Roles diff
  const curRoles = new Map(current.roles.map((r) => [r.id, r]));
  const draftRoles = new Map(draftCfg.roles.map((r) => [r.id, r]));

  const rolesAdded: string[] = [];
  const rolesRemoved: string[] = [];
  const rolesChanged: string[] = [];

  for (const [id, r] of draftRoles) {
    const prev = curRoles.get(id);
    if (!prev) {
      rolesAdded.push(id);
    } else {
      const installedRolePath = resolve(ctx.root, ".factory", "roles", `${id}.md`);
      const installedRoleBody = existsSync(installedRolePath) ? readFileSync(installedRolePath, "utf8") : null;
      const draftRoleBody = r.body ?? `# ${id}\n`;

      // Compare definition and rendered body bytes (missing installed prompt counts as changed)
      const changed =
        prev.stage !== r.stage ||
        prev.adapter !== r.adapter ||
        prev.requires_pr !== r.requires_pr ||
        JSON.stringify(prev.env_allow) !== JSON.stringify(r.env_allow) ||
        installedRoleBody === null ||
        installedRoleBody !== draftRoleBody;
      if (changed) rolesChanged.push(id);
    }
  }
  for (const id of curRoles.keys()) {
    if (!draftRoles.has(id)) rolesRemoved.push(id);
  }

  // Checks diff
  const curChecks = new Map(current.checks.map((c) => [c.id, c]));
  const draftChecks = new Map(draftCfg.checks.map((c) => [c.id, c]));

  const checksAdded: string[] = [];
  const checksRemoved: string[] = [];
  const checksChanged: string[] = [];

  for (const [id, c] of draftChecks) {
    const prev = curChecks.get(id);
    if (!prev) {
      checksAdded.push(id);
    } else {
      const definitionChanged =
        prev.command !== c.command ||
        prev.timeout_sec !== c.timeout_sec ||
        prev.kind !== c.kind;

      let checkFileChanged = false;
      if (c.file === undefined) {
        checkFileChanged = prev.file !== undefined;
      } else if (prev.file === undefined) {
        checkFileChanged = true;
      } else {
        const draftCheckPath = resolve(draftDir, c.file);
        const installedCheckPath = resolve(ctx.root, prev.file);
        const installedExists = existsSync(installedCheckPath);
        if (!installedExists) {
          checkFileChanged = true;
        } else {
          const draftBytes = readFileSync(draftCheckPath);
          const installedBytes = readFileSync(installedCheckPath);
          checkFileChanged = !draftBytes.equals(installedBytes);
        }
      }

      if (definitionChanged || checkFileChanged) checksChanged.push(id);
    }
  }
  for (const id of curChecks.keys()) {
    if (!draftChecks.has(id)) checksRemoved.push(id);
  }

  // Adapters diff
  const curAdapters = new Map(Object.entries(current.adapters));
  const draftAdapters = new Map(Object.entries(draftCfg.adapters));

  const adaptersAdded: string[] = [];
  const adaptersRemoved: string[] = [];
  const adaptersChanged: string[] = [];

  for (const [name, a] of draftAdapters) {
    const prev = curAdapters.get(name);
    if (!prev) {
      adaptersAdded.push(name);
    } else {
      if (JSON.stringify(prev) !== JSON.stringify(a)) adaptersChanged.push(name);
    }
  }
  for (const name of curAdapters.keys()) {
    if (!draftAdapters.has(name)) adaptersRemoved.push(name);
  }

  const changes: ApplyChanges = {
    roles: { added: rolesAdded.sort(), removed: rolesRemoved.sort(), changed: rolesChanged.sort() },
    checks: { added: checksAdded.sort(), removed: checksRemoved.sort(), changed: checksChanged.sort() },
    adapters: { added: adaptersAdded.sort(), removed: adaptersRemoved.sort(), changed: adaptersChanged.sort() },
  };

  if (current.approval !== draftCfg.approval) {
    changes.approval = { from: current.approval, to: draftCfg.approval };
  }
  if (JSON.stringify(current.tiers.rules) !== JSON.stringify(draftCfg.tiers.rules)) {
    changes.tiers = { from: current.tiers.rules, to: draftCfg.tiers.rules };
  }
  if (current.release.command !== draftCfg.release.command) {
    changes.release = { from: current.release.command, to: draftCfg.release.command };
  }
  if (current.cancel.command !== draftCfg.cancel.command) {
    changes.cancel = { from: current.cancel.command, to: draftCfg.cancel.command };
  }
  if (JSON.stringify(current.plan_review) !== JSON.stringify(draftCfg.plan_review)) {
    changes.plan_review = { from: current.plan_review, to: draftCfg.plan_review };
  }
  if (JSON.stringify(current.budgets) !== JSON.stringify(draftCfg.budgets)) {
    changes.budgets = { from: current.budgets, to: draftCfg.budgets };
  }

  return changes;
}

/** Check busy preconditions against current board: no active tasks, no queued/blocked referencing removed roles/checks. */
export function assertApplyNotBusy(board: Board, draftCfg: Config): void {
  const activeTasks = Object.values(board.tasks).filter(
    (t) => t.status === "claimed" || t.status === "submitted",
  );
  if (activeTasks.length > 0) {
    const list = activeTasks.map((t) => `${t.task_id}:${t.status}`).join(" ");
    throw new EfkError(
      "APPLY_BUSY",
      `Active tasks in flight: ${list}.`,
      "Wait for active tasks to complete or drain them before applying config changes.",
    );
  }

  const newRoleIds = new Set(draftCfg.roles.map((r) => r.id));
  const newCheckIds = new Set(draftCfg.checks.map((c) => c.id));

  // Check queued or blocked tasks
  const waitingTasks = Object.values(board.tasks).filter(
    (t) => t.status === "queued" || t.status === "blocked" || t.status === "blocked_human" || t.status === "blocked_founder",
  );

  for (const t of waitingTasks) {
    if (!newRoleIds.has(t.role)) {
      throw new EfkError(
        "APPLY_BUSY",
        `Task ${t.task_id} (${t.status}) requires role '${t.role}' which is removed in the draft.`,
        "Cancel or finish tasks before removing their role.",
      );
    }

    const planState = board.plans[t.plan_id];
    if (planState?.plan_body) {
      let rawPlan: { tasks?: Array<{ id?: string; checks?: string[] }> } | null = null;
      try {
        rawPlan = Bun.YAML.parse(planState.plan_body) as { tasks?: Array<{ id?: string; checks?: string[] }> };
      } catch {
        rawPlan = null;
      }
      const matchingTask = rawPlan?.tasks?.find((pt) => `${t.plan_id}.${pt.id}` === t.task_id);
      const checks = matchingTask?.checks ?? [];
      for (const checkId of checks) {
        if (!newCheckIds.has(checkId)) {
          throw new EfkError(
            "APPLY_BUSY",
            `Task ${t.task_id} (${t.status}) uses check '${checkId}' which is removed in the draft.`,
            "Cancel or finish tasks before removing checks their plan uses.",
          );
        }
      }
    }
  }
}

/** `efk apply [draft.yaml]` command */
export async function apply(
  ctx: Ctx,
  draftPath: string = configFile(ctx),
  opts: ApplyOpts = {},
): Promise<{ ok?: true; changes?: ApplyChanges; confirm?: string }> {
  // Pre-validate draft syntax & structure
  const draftCfg = validateDraft(draftPath);
  const currentCfg = loadConfig(ctx);
  const { token } = computeDraftHash(draftPath);
  const changes = diffDraft(currentCfg, draftCfg, ctx, dirname(draftPath));

  const hasApprovalFlags = opts.byChat || Boolean(opts.quote) || Boolean(opts.confirm);
  const isTty = ctx.prompter.isInteractive();

  // Without approval flags and without a TTY: print preview {changes, confirm} and exit 0
  if (!hasApprovalFlags && !isTty) {
    return { changes, confirm: token };
  }

  // Pre-flight check under board state before asking user
  const events = readEvents(ctx);
  const preBoard = replay(events);
  assertApplyNotBusy(preBoard, draftCfg);

  let proof: ApprovalProof;
  const what = `Apply changes from ${draftPath}`;
  if (opts.byChat) {
    proof = await humanApprovalProof(ctx, currentCfg, `Apply config changes (token ${token})?`, {
      byChat: true,
      quote: opts.quote,
    });
    assertConfirm({ byChat: true, confirm: opts.confirm }, token, what);
  } else {
    assertConfirm({ byChat: false, confirm: opts.confirm }, token, what);
    const challengeSha = await humanChallenge(ctx, `Apply config changes (token ${token})?`);
    proof = {
      approved_via: "tty",
      quote: "typed terminal challenge",
      quote_sha256: challengeSha,
      challenge_sha256: challengeSha,
    };
  }

  return mutate(ctx, (tx) => {
    // Re-hash draft under the lock to detect any modifications during approval
    const freshHash = computeDraftHash(draftPath);
    assertConfirm(opts as { byChat: boolean; confirm?: string }, freshHash.token, what);

    // Re-verify busy checks under the lock with fresh draft config if needed
    const freshDraftCfg = validateDraft(draftPath);
    assertApplyNotBusy(tx.board(), freshDraftCfg);

    // Write new config files
    writeFactoryConfig(ctx, draftPath, freshDraftCfg, "apply");

    // Emit config_applied event
    tx.emit({
      event: "config_applied",
      config_sha256: freshHash.fullSha,
      approved_via: proof.approved_via,
      quote_sha256: proof.quote_sha256,
      challenge_sha256: proof.challenge_sha256,
      quote: proof.quote,
    });

    return { ok: true as const };
  });
}
