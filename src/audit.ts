import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./ctx";
import { parseYaml } from "./config";

export type Finding = {
  file: string;
  line: number;
  code: "RITUAL" | "DUPLICATE" | "CONTRADICTION" | "OVERSIZE";
  text: string;
};

export const OVERSIZE_BYTES = 8000;

const RITUALS = [
  /\bthink (step[- ]by[- ]step|carefully)\b/i,
  /\bdouble[- ]check\b/i,
  /\b(be )?(maximally|extremely|very) thorough\b/i,
  /\btake a deep breath\b/i,
  /\buse a scratch ?pad\b/i,
  /\bverify your (own )?work\b/i,
];

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDupEligible = (line: string) => !/^\|/.test(line) && !/^#+\s/.test(line);

const listFiles = (dir: string, ext: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)).sort() : []);

export function auditText(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Map<string, number>();
  const rules = new Map<string, { verb: "always" | "never"; line: number }>();
  const lines = text.split("\n");
  let inFence = false;

  lines.forEach((raw, i) => {
    const line = i + 1;
    const t = raw.trim();

    if (/^```/.test(t)) {
      inFence = !inFence;
      return;
    }
    if (inFence || t === "") return;

    if (RITUALS.some((r) => r.test(t))) out.push({ file, line, code: "RITUAL", text: t });

    if (isDupEligible(t)) {
      const n = norm(t);
      if (n.length >= 12) {
        if (seen.has(n)) out.push({ file, line, code: "DUPLICATE", text: t });
        else seen.set(n, line);
      }
    }

    const m = /^(?:[-*]\s*)?(always|never)\s+(.+?)[.!]?$/i.exec(t);
    if (m && m[1] && m[2]) {
      const verb = m[1].toLowerCase() as "always" | "never";
      const obj = norm(m[2]);
      const prev = rules.get(obj);
      if (prev && prev.verb !== verb) out.push({ file, line, code: "CONTRADICTION", text: t });
      else if (!prev) rules.set(obj, { verb, line });
    }
  });

  const size = Buffer.byteLength(text);
  if (size > OVERSIZE_BYTES) out.push({ file, line: lines.length, code: "OVERSIZE", text: `${size} bytes > ${OVERSIZE_BYTES}` });
  return out;
}

export function auditFactory(c: Ctx): Finding[] {
  const findings: Finding[] = [];
  const root = c.root;

  const addFile = (rel: string) => {
    const full = join(root, rel);
    if (!existsSync(full)) return;
    findings.push(...auditText(rel, readFileSync(full, "utf8")));
  };

  addFile("FACTORY.md");

  const rolesDir = join(root, ".factory", "roles");
  for (const f of listFiles(rolesDir, ".md")) addFile(join(".factory", "roles", f));

  const plansDir = join(root, ".factory", "plans");
  for (const f of listFiles(plansDir, ".yaml")) {
    const rel = join(".factory", "plans", f);
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    let parsed: unknown;
    try {
      parsed = parseYaml(readFileSync(full, "utf8"), rel);
    } catch {
      continue;
    }
    if (!isObj(parsed) || !Array.isArray(parsed.tasks)) continue;
    for (const task of parsed.tasks) {
      if (!isObj(task) || typeof task.id !== "string" || typeof task.description !== "string") continue;
      findings.push(...auditText(`${rel}#${task.id}`, task.description));
    }
  }

  return findings;
}
