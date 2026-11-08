import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { appendLine, buildEvent, readEvents, type EmitInput } from "../events";
import { sha256 } from "../hash";
import { scrubString } from "../scrub";

type Workflow = {
  title: string;
  trigger: string;
  steps: string[];
  checkedBy: string;
  doneWhen: string;
  shipsTo: string;
  neverWithoutMe?: string;
  source: string;
  sectionText: string;
};

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/;
const ADDRESS_RE = /\b\d{1,6}\s+[A-Za-z0-9.'-]+\s+(Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way)\b/i;

const reqLine = (lines: string[], prefix: string, title: string): string => {
  const line = lines.find((l) => l.startsWith(prefix));
  if (!line) throw new EfkError("WORKFLOW_INVALID", `${title}: missing ${prefix}`, "Use the required workflows.md format and retry.");
  const value = line.slice(prefix.length).trim();
  if (!value) throw new EfkError("WORKFLOW_INVALID", `${title}: empty ${prefix}`, "Use the required workflows.md format and retry.");
  return value;
};

function parseWorkflows(body: string): Workflow[] {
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

function assertNoPii(body: string): void {
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = piiMatch(line);
    if (match) throw new EfkError("WORKFLOW_PII", `line ${i + 1}: matched \`${match}\``, "Remove private data and keep only workflow step descriptions.");
  }
}

export function importWorkflows(ctx: Ctx, path: string): { ok: true; imported: number; duplicate: number } {
  loadConfig(ctx); // enforces initialized factory
  const body = readFileSync(path, "utf8");
  assertNoPii(body);
  const workflows = parseWorkflows(body);
  const dir = fpath(ctx, "workflows");
  mkdirSync(dir, { recursive: true });

  let imported = 0;
  let duplicate = 0;
  let prev = readEvents(ctx).at(-1);

  for (const wf of workflows) {
    const id = slug(wf.title);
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

  return { ok: true, imported, duplicate };
}
