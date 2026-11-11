import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { appendLine, buildEvent, readEvents, type EmitInput } from "../events";
import { sha256 } from "../hash";
import { scrubString } from "../scrub";

export type Workflow = {
  title: string;
  trigger: string;
  steps: string[];
  checkedBy: string;
  doneWhen: string;
  shipsTo: string;
  neverWithoutMe?: string;
  source: string;
  sectionText: string;
  inputs?: string[];
  tools?: string;
  rules?: string[];
  exceptions?: string[];
  qualityBar?: string;
  goodExample?: string;
  badExample?: string;
  approvalPoints?: string;
  cadence?: string;
  role?: string;
  observedSteps?: string[];
  observedFrom?: string;
};

export type IncompleteWorkflow = {
  id: string;
  missing: string[];
};

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/;
const ADDRESS_RE = /\b\d{1,6}\s+[A-Za-z0-9.'-]+\s+(Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way)\b/i;

const INPUT_RE = /^[a-z][a-z0-9_]*$/;
const ROLE_RE = /^[a-z][a-z0-9-]*$/;

const reqLine = (lines: string[], prefix: string, title: string): string => {
  const line = lines.find((l) => l.startsWith(prefix));
  if (!line) throw new EfkError("WORKFLOW_INVALID", `${title}: missing ${prefix}`, "Use the required workflows.md format and retry.");
  const value = line.slice(prefix.length).trim();
  if (!value) throw new EfkError("WORKFLOW_INVALID", `${title}: empty ${prefix}`, "Use the required workflows.md format and retry.");
  return value;
};

const optLine = (lines: string[], prefix: string, title: string): string | undefined => {
  const line = lines.find((l) => l.startsWith(prefix));
  if (!line) return undefined;
  const value = line.slice(prefix.length).trim();
  if (!value) throw new EfkError("WORKFLOW_INVALID", `${title}: empty ${prefix}`, "Use the required workflows.md format and retry.");
  return value;
};

const optBullets = (lines: string[], header: string, title: string): string[] | undefined => {
  const headerIdx = lines.findIndex((l) => l.startsWith(`${header}:`));
  if (headerIdx < 0) return undefined;
  const headerLine = lines[headerIdx]!.trim();
  const inline = headerLine.slice(`${header}:`.length).trim();
  if (inline) {
    throw new EfkError("WORKFLOW_INVALID", `${title}: ${header}: must be a bullet list.`, "Use the required workflows.md format and retry.");
  }
  const items: string[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (!l) continue;
    if (/^[A-Za-z].*:\s*/.test(l)) break;
    const m = /^-\s+(.+)$/.exec(l);
    if (m) items.push(m[1]!);
  }
  if (!items.length) {
    throw new EfkError("WORKFLOW_INVALID", `${title}: ${header}: must have at least one bullet.`, "Use the required workflows.md format and retry.");
  }
  return items;
};

export function parseWorkflows(body: string): Workflow[] {
  const sections = body.split(/^##\s+/m).slice(1);
  if (!sections.length) throw new EfkError("WORKFLOW_INVALID", "No workflows found.", "Add at least one `## <title>` workflow section.");
  const out: Workflow[] = [];

  for (const raw of sections) {
    const [head, ...rest] = raw.split("\n");
    const title = (head ?? "").trim();
    const lines = rest.map((l) => l.trimEnd());
    const trigger = reqLine(lines, "Trigger:", title);
    const checkedBy = reqLine(lines, "Checked by:", title);
    const doneWhen = reqLine(lines, "Done when:", title);
    const shipsTo = reqLine(lines, "Ships to:", title);
    const source = reqLine(lines, "Source:", title);
    const never = lines.find((l) => l.startsWith("Never without me:"));

    const stepsHeader = lines.findIndex((l) => l === "Steps:");
    if (stepsHeader < 0) throw new EfkError("WORKFLOW_INVALID", `${title}: missing Steps:`, "Use the required workflows.md format and retry.");
    const steps: string[] = [];
    for (let i = stepsHeader + 1; i < lines.length; i++) {
      const l = lines[i]!.trim();
      if (!l) continue;
      if (/^[A-Za-z].*:\s*/.test(l)) break;
      const m = /^\d+\.\s+(.+)$/.exec(l);
      if (m) steps.push(m[1]!);
    }
    if (!steps.length) throw new EfkError("WORKFLOW_INVALID", `${title}: Steps must be a numbered list.`, "Use the required workflows.md format and retry.");

    // Optional single-line fields
    const rawInputs = optLine(lines, "Inputs:", title);
    let inputs: string[] | undefined;
    if (rawInputs !== undefined) {
      const parts = rawInputs.split(",").map((s) => s.trim());
      if (parts.length === 0 || parts.some((p) => !p)) {
        throw new EfkError("WORKFLOW_INVALID", `${title}: bad input name \`\``, "Input names must match ^[a-z][a-z0-9_]*$.");
      }
      for (const item of parts) {
        if (!INPUT_RE.test(item)) {
          throw new EfkError("WORKFLOW_INVALID", `${title}: bad input name \`${item}\``, "Input names must match ^[a-z][a-z0-9_]*$.");
        }
      }
      inputs = parts;
    }

    const tools = optLine(lines, "Tools:", title);
    const qualityBar = optLine(lines, "Quality bar:", title);
    const goodExample = optLine(lines, "Good example:", title);
    const badExample = optLine(lines, "Bad example:", title);
    const approvalPoints = optLine(lines, "Approval points:", title);
    const cadence = optLine(lines, "Cadence:", title);
    const role = optLine(lines, "Role:", title);
    if (role !== undefined && !ROLE_RE.test(role)) {
      throw new EfkError("WORKFLOW_INVALID", `${title}: bad role name \`${role}\``, "Role names must match ^[a-z][a-z0-9-]*$.");
    }

    // Optional list fields
    const rules = optBullets(lines, "Rules", title);
    const exceptions = optBullets(lines, "Exceptions", title);

    const observedStepsHeader = lines.findIndex((l) => l === "Observed steps:");
    let observedSteps: string[] | undefined;
    if (observedStepsHeader >= 0) {
      observedSteps = [];
      for (let i = observedStepsHeader + 1; i < lines.length; i++) {
        const l = lines[i]!.trim();
        if (!l) continue;
        if (/^[A-Za-z].*:\s*/.test(l)) break;
        const m = /^\d+\.\s+(.+)$/.exec(l);
        if (m) observedSteps.push(m[1]!);
      }
      if (!observedSteps.length) {
        throw new EfkError("WORKFLOW_INVALID", `${title}: Observed steps must be a numbered list.`, "Use the required workflows.md format and retry.");
      }
    }

    const observedFrom = optLine(lines, "Observed from:", title);

    out.push({
      title,
      trigger,
      steps,
      checkedBy,
      doneWhen,
      shipsTo,
      neverWithoutMe: never ? never.slice("Never without me:".length).trim() : undefined,
      source,
      sectionText: `## ${title}\n${rest.join("\n").trim()}\n`,
      inputs,
      tools,
      rules,
      exceptions,
      qualityBar,
      goodExample,
      badExample,
      approvalPoints,
      cadence,
      role,
      observedSteps,
      observedFrom,
    });
  }

  const seen = new Set<string>();
  for (const wf of out) {
    const id = slug(wf.title);
    if (seen.has(id)) throw new EfkError("WORKFLOW_INVALID", `Duplicate workflow id: ${id}`, "Use unique workflow titles.");
    seen.add(id);
  }

  return out;
}

function slug(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function piiMatch(line: string): string | null {
  return (EMAIL_RE.exec(line)?.[0] ?? PHONE_RE.exec(line)?.[0] ?? ADDRESS_RE.exec(line)?.[0] ?? (scrubString(line) !== line ? line : null));
}

export function assertNoPii(body: string): void {
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = piiMatch(line);
    if (match) throw new EfkError("WORKFLOW_PII", `line ${i + 1}: matched \`${match}\``, "Remove private data and keep only workflow step descriptions.");
  }
}

export function importWorkflows(ctx: Ctx, path: string): { ok: true; imported: number; duplicate: number; incomplete: IncompleteWorkflow[] } {
  loadConfig(ctx); // enforces initialized factory
  const body = readFileSync(path, "utf8");
  assertNoPii(body);
  const workflows = parseWorkflows(body);
  const dir = fpath(ctx, "workflows");
  mkdirSync(dir, { recursive: true });

  let imported = 0;
  let duplicate = 0;
  let prev = readEvents(ctx).at(-1);

  const incomplete: IncompleteWorkflow[] = [];

  for (const wf of workflows) {
    const id = slug(wf.title);

    const missing: string[] = [];
    if (wf.inputs === undefined) missing.push("Inputs");
    if (wf.tools === undefined) missing.push("Tools");
    if (wf.rules === undefined) missing.push("Rules");
    if (wf.exceptions === undefined) missing.push("Exceptions");
    if (wf.qualityBar === undefined) missing.push("Quality bar");
    if (wf.goodExample === undefined) missing.push("Good example");
    if (wf.badExample === undefined) missing.push("Bad example");
    if (missing.length > 0) {
      incomplete.push({ id, missing });
    }

    const target = join(dir, `${id}.md`);
    const content = wf.sectionText;
    const hash = sha256(content);
    const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
    if (existing && sha256(existing) === hash) {
      duplicate++;
      continue;
    }
    writeFileSync(target, content);
    const event: EmitInput = {
      event: "workflow_imported",
      workflow_title: wf.title,
      workflow_source: wf.source,
      workflow_sha256: hash,
    };
    const built = buildEvent(prev, ctx, event);
    appendLine(ctx, built);
    prev = built;
    imported++;
  }

  return { ok: true, imported, duplicate, incomplete };
}
