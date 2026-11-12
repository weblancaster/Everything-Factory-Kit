import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_INDEX_LINES, MAX_ROLE_LINES, validateConfig } from "../config";
import { EfkError } from "../errors";
import { assertNoPii, parseWorkflows, type Workflow } from "./import-workflows";
import { embeddedCheckTemplate } from "../embedded";

export type CompileOpts = {
  out?: string;
  name?: string;
};

const lines = (s: string): number => s.replace(/\n$/, "").split("\n").length;

function slug(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

type WorkflowGroup = {
  rawId: string;
  roleId: string;
  workflows: Workflow[];
};

export function compileWorkflows(workflowsPath: string, opts: CompileOpts = {}): string {
  if (opts.out) {
    const resolvedOut = resolve(opts.out);
    if (existsSync(resolvedOut)) {
      throw new EfkError("USAGE", `output file ${opts.out} already exists`, "Refusing to overwrite existing file.");
    }
  }

  const content = readFileSync(workflowsPath, "utf8");
  assertNoPii(content);
  const workflows = parseWorkflows(content);

  // Group PRODUCE roles
  // "grouped by Role: when set; workflows without Role: are grouped by identical Ships to: text, role id = slug of it"
  const groupMap = new Map<string, Workflow[]>();
  const groupOrder: string[] = [];

  for (const wf of workflows) {
    const key = wf.role ? `role:${wf.role}` : `ships:${wf.shipsTo}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, []);
      groupOrder.push(key);
    }
    groupMap.get(key)!.push(wf);
  }

  // Deterministic ids:
  // "a generated id equal to planner, reviewer or releaser gets suffix -work;
  //  an empty slug becomes producer-<n> (n = group order);
  //  two groups with the same id get -2, -3... in file order. Ids always match ^[a-z][a-z0-9-]*$."
  const groups: WorkflowGroup[] = [];
  const usedIds = new Map<string, number>();

  for (let i = 0; i < groupOrder.length; i++) {
    const key = groupOrder[i]!;
    const wfs = groupMap.get(key)!;
    const n = i + 1; // 1-based group order

    let rawId: string;
    if (key.startsWith("role:")) {
      rawId = key.slice(5);
    } else {
      const s = slug(key.slice(6));
      rawId = s || `producer-${n}`;
    }

    if (rawId === "planner" || rawId === "reviewer" || rawId === "releaser") {
      rawId = `${rawId}-work`;
    }

    const currentCount = (usedIds.get(rawId) ?? 0) + 1;
    usedIds.set(rawId, currentCount);

    const roleId = currentCount === 1 ? rawId : `${rawId}-${currentCount}`;
    groups.push({ rawId, roleId, workflows: wfs });
  }

  if (groups.length > 12) {
    const groupNames = groups.map((g) => g.roleId).join(", ");
    throw new EfkError(
      "WORKFLOWS_NEED_GROUPING",
      `found ${groups.length} produce groups (${groupNames}), max allowed is 12`,
      "add Role: to group workflows",
    );
  }

  // Build roles
  // 1 PLAN planner
  // N PRODUCE roles
  // 1 VERIFY reviewer
  // 1 RELEASE releaser
  const roles: Array<{ id: string; stage: "PLAN" | "PRODUCE" | "VERIFY" | "RELEASE"; body?: string }> = [];

  roles.push({ id: "planner", stage: "PLAN" });

  for (const group of groups) {
    const bodyParts: string[] = [];
    for (const wf of group.workflows) {
      const wfLines: string[] = [];
      wfLines.push(`## ${wf.title}`);
      wfLines.push("Steps:");
      for (let sIdx = 0; sIdx < wf.steps.length; sIdx++) {
        wfLines.push(`${sIdx + 1}. ${wf.steps[sIdx]}`);
      }
      if (wf.rules && wf.rules.length > 0) {
        wfLines.push("Rules:");
        for (const rule of wf.rules) {
          wfLines.push(`- ${rule}`);
        }
      }
      if (wf.exceptions && wf.exceptions.length > 0) {
        wfLines.push("Exceptions:");
        for (const ex of wf.exceptions) {
          wfLines.push(`- ${ex}`);
        }
      }
      if (wf.qualityBar) {
        wfLines.push(`Quality bar: ${wf.qualityBar}`);
      }
      wfLines.push(`Done when: ${wf.doneWhen}`);
      wfLines.push("Read the Intent section in your capsule.");
      bodyParts.push(wfLines.join("\n"));
    }
    const roleBody = bodyParts.join("\n\n");
    if (lines(roleBody) > MAX_ROLE_LINES) {
      throw new EfkError(
        "WORKFLOWS_TOO_LARGE",
        `role ${group.roleId} body is ${lines(roleBody)} lines; max ${MAX_ROLE_LINES}`,
        "split the workflow or group fewer workflows per Role:",
      );
    }
    roles.push({
      id: group.roleId,
      stage: "PRODUCE",
      body: roleBody,
    });
  }

  // reviewer body:
  // "per workflow, its Checked by, Quality bar, Good/Bad example, and "Score 0 when the work breaks a Rule or Never without me"."
  const reviewerParts: string[] = [];
  for (const wf of workflows) {
    const revLines: string[] = [];
    revLines.push(`## ${wf.title}`);
    revLines.push(`Checked by: ${wf.checkedBy}`);
    if (wf.qualityBar) {
      revLines.push(`Quality bar: ${wf.qualityBar}`);
    }
    if (wf.goodExample) {
      revLines.push(`Good example: ${wf.goodExample}`);
    }
    if (wf.badExample) {
      revLines.push(`Bad example: ${wf.badExample}`);
    }
    revLines.push("Score 0 when the work breaks a Rule or Never without me.");
    reviewerParts.push(revLines.join("\n"));
  }
  const reviewerBody = reviewerParts.join("\n\n");
  if (lines(reviewerBody) > MAX_ROLE_LINES) {
    throw new EfkError(
      "WORKFLOWS_TOO_LARGE",
      `role reviewer body is ${lines(reviewerBody)} lines; max ${MAX_ROLE_LINES}`,
      "split the workflow or group fewer workflows per Role:",
    );
  }
  roles.push({
    id: "reviewer",
    stage: "VERIFY",
    body: reviewerBody,
  });

  roles.push({ id: "releaser", stage: "RELEASE" });

  // tiers.rules:
  // "for each PRODUCE role with any workflow that has Never without me: or Approval points: -> {match: {role}, min_tier: HUMAN}."
  const tierRules: Array<{ match: { role: string }; min_tier: "HUMAN" }> = [];
  for (const group of groups) {
    const hasHumanTrigger = group.workflows.some(
      (wf) => Boolean(wf.neverWithoutMe && wf.neverWithoutMe.trim()) || Boolean(wf.approvalPoints && wf.approvalPoints.trim()),
    );
    if (hasHumanTrigger) {
      tierRules.push({
        match: { role: group.roleId },
        min_tier: "HUMAN",
      });
    }
  }

  // index: a FACTORY.md summary listing workflows -> roles
  const indexLines: string[] = [];
  indexLines.push(`# ${opts.name ?? "factory"}`);
  indexLines.push("");
  indexLines.push("## Workflows");
  for (const group of groups) {
    for (const wf of group.workflows) {
      indexLines.push(`- ${wf.title} -> ${group.roleId}`);
    }
  }
  const index = indexLines.join("\n");
  if (lines(index) > MAX_INDEX_LINES) {
    throw new EfkError(
      "WORKFLOWS_TOO_LARGE",
      `FACTORY.md index is ${lines(index)} lines; max ${MAX_INDEX_LINES}`,
      "split the workflow or group fewer workflows per Role:",
    );
  }

  // checks: exactly the START-HERE artifact-nonempty check
  const checks = [
    {
      id: "artifact-nonempty",
      kind: "script",
      command: "bun .factory/checks/check-nonempty.ts",
      timeout_sec: 20,
      file: "checks/check-nonempty.ts",
    },
  ];

  const draftObj: Record<string, unknown> = {
    name: opts.name ?? "factory",
    index,
    approval: "chat",
    roles,
  };

  if (groups.length >= 4) {
    draftObj.limits = { max_producers: groups.length };
  }

  draftObj.checks = checks;
  draftObj.budgets = {
    wall_sec: 1800,
    claim_ttl_sec: 3600,
    max_active_runs: 2,
  };
  draftObj.tiers = {
    rules: tierRules,
  };
  draftObj.release = {};
  draftObj.cancel = {};

  const { problems } = validateConfig(draftObj);
  if (problems.length > 0) {
    throw new EfkError(
      problems[0]!.code,
      `Generated draft failed validation: ${problems.map((p) => p.message).join("; ")}`,
      "Check workflows compilation.",
    );
  }

  const yamlOutput = Bun.YAML.stringify(draftObj, null, 2);

  if (opts.out) {
    const outPath = resolve(opts.out);
    const outDir = dirname(outPath);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(outPath, yamlOutput, "utf8");

    // "writes checks/check-nonempty.ts next to --out from efk guide --check-template output when --out is given and the file does not exist."
    const checkScriptPath = join(outDir, "checks", "check-nonempty.ts");
    if (!existsSync(checkScriptPath)) {
      mkdirSync(dirname(checkScriptPath), { recursive: true });
      writeFileSync(checkScriptPath, embeddedCheckTemplate(), "utf8");
    }
  }

  return yamlOutput;
}
