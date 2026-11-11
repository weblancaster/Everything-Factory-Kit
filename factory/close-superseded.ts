// Close superseded PRs from prior attempts.
// Usage: bun factory/close-superseded.ts [--task <task_id>] [--dry-run]
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface CloseSupersededOpts {
  task?: string;
  dryRun?: boolean;
}

export interface PlanItem {
  task: string;
  pr: number;
  keep: number | null;
  action: "close" | "skip";
  reason?: string;
}

interface BoardData {
  tasks?: Record<string, { run_id?: string | null; task_id?: string }>;
}

interface PrArtifact {
  number?: unknown;
  branch?: unknown;
  head_sha?: unknown;
}

function gh(...args: string[]) {
  return spawnSync("gh", args, { encoding: "utf8" });
}

export function checkGhAvailable(): boolean {
  try {
    const r = gh("--version");
    if (r.status !== 0) return false;
    const auth = gh("auth", "status");
    if (auth.status !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseArgs(argv: string[]): CloseSupersededOpts {
  const opts: CloseSupersededOpts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--task" && i + 1 < argv.length) {
      opts.task = argv[++i];
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

export function runCloseSuperseded(
  cwd: string,
  opts: CloseSupersededOpts = {},
  customGh?: (...args: string[]) => { status: number | null; stdout: string; stderr: string },
): { ok: boolean; ghUnavailable?: boolean; plan: PlanItem[] } {
  const ghRunner = customGh ?? gh;

  // Check gh availability first unless customGh is injected
  if (!customGh) {
    if (!checkGhAvailable()) {
      console.log("GH_UNAVAILABLE");
      return { ok: true, ghUnavailable: true, plan: [] };
    }
  }

  const factoryDir = join(cwd, ".factory");
  const boardPath = join(factoryDir, "board.json");
  if (!existsSync(boardPath)) {
    return { ok: true, plan: [] };
  }

  let board: BoardData = {};
  try {
    board = JSON.parse(readFileSync(boardPath, "utf8")) as BoardData;
  } catch {
    return { ok: true, plan: [] };
  }

  const tasks = board.tasks ?? {};
  // If --task is specified, filter for that task; else all tasks in board
  const taskIds = Object.keys(tasks).filter((id) => (opts.task ? id === opts.task : true));

  const artifactsDir = join(factoryDir, "artifacts");
  if (!existsSync(artifactsDir)) {
    return { ok: true, plan: [] };
  }

  let runEntries: string[] = [];
  try {
    runEntries = readdirSync(artifactsDir);
  } catch {
    return { ok: true, plan: [] };
  }

  // Map task_id -> array of { run_id, attempt, prNumber, branch }
  const runRegex = /^(.*)-a(\d+)$/;
  const taskArtifacts = new Map<string, Array<{ run_id: string; attempt: number; pr: number; branch: string }>>();

  for (const entry of runEntries) {
    const match = runRegex.exec(entry);
    if (!match) continue;
    const taskId = match[1];
    const attempt = Number(match[2]);
    if (!taskId) continue;
    const prJsonPath = join(artifactsDir, entry, "pr.json");
    if (!existsSync(prJsonPath)) continue;

    try {
      const parsed = JSON.parse(readFileSync(prJsonPath, "utf8")) as PrArtifact;
      if (typeof parsed.number === "number" && typeof parsed.branch === "string") {
        const list = taskArtifacts.get(taskId) ?? [];
        list.push({ run_id: entry, attempt, pr: parsed.number, branch: parsed.branch });
        taskArtifacts.set(taskId, list);
      }
    } catch {
      // ignore malformed pr.json
    }
  }

  const plan: PlanItem[] = [];

  for (const taskId of taskIds) {
    const taskObj = tasks[taskId];
    const currentRunId = taskObj?.run_id ?? null;
    let keepPr: number | null = null;

    if (currentRunId) {
      const keepPrPath = join(artifactsDir, currentRunId, "pr.json");
      if (existsSync(keepPrPath)) {
        try {
          const keepData = JSON.parse(readFileSync(keepPrPath, "utf8")) as PrArtifact;
          if (typeof keepData.number === "number") {
            keepPr = keepData.number;
          }
        } catch {
          // ignore
        }
      }
    }

    const runsForTask = taskArtifacts.get(taskId) ?? [];
    // Every other PR number found in that task's pr.json files is a candidate
    // Deduplicate candidate PRs
    const candidatePrs = new Map<number, string>(); // pr -> branch
    for (const r of runsForTask) {
      if (keepPr !== null && r.pr === keepPr) {
        continue;
      }
      candidatePrs.set(r.pr, r.branch);
    }

    for (const [candidatePr, expectedBranch] of candidatePrs.entries()) {
      // Query gh pr view <n> --json state,headRefName
      const r = ghRunner("pr", "view", String(candidatePr), "--json", "state,headRefName");
      if (r.status !== 0) {
        plan.push({ task: taskId, pr: candidatePr, keep: keepPr, action: "skip", reason: "gh view failed" });
        continue;
      }

      let info: { state?: string; headRefName?: string } = {};
      try {
        info = JSON.parse(r.stdout) as typeof info;
      } catch {
        plan.push({ task: taskId, pr: candidatePr, keep: keepPr, action: "skip", reason: "gh view invalid json" });
        continue;
      }

      if (info.state !== "OPEN" || info.headRefName !== expectedBranch) {
        plan.push({
          task: taskId,
          pr: candidatePr,
          keep: keepPr,
          action: "skip",
          reason: `state=${info.state ?? "unknown"}, branch=${info.headRefName ?? "unknown"}`,
        });
        continue;
      }

      // Candidate is OPEN and headRefName matches pr.json branch
      plan.push({ task: taskId, pr: candidatePr, keep: keepPr, action: "close" });

      if (!opts.dryRun) {
        const comment =
          keepPr !== null
            ? `Superseded by #${keepPr} (${taskId}). Closed automatically by efk; not merged.`
            : `Superseded by a later attempt (${taskId}). Closed automatically by efk; not merged.`;
        const closeRes = ghRunner("pr", "close", String(candidatePr), "--comment", comment);
        if (closeRes.status === 0) {
          console.log(`Closed PR #${candidatePr} (${taskId})`);
        } else {
          console.error(`Failed to close PR #${candidatePr}: ${closeRes.stderr || closeRes.stdout}`);
        }
      }
    }
  }

  if (opts.dryRun) {
    for (const item of plan) {
      console.log(JSON.stringify(item));
    }
  }

  return { ok: true, plan };
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  runCloseSuperseded(process.cwd(), opts);
}
