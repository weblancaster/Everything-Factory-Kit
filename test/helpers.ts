import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../src/ctx";
import type { EventName, Envelope } from "../src/events";
import type { Prompter } from "../src/prompter";
import { run } from "../src/cli";

if (process.env.EFK_HARNESS_ADAPTER === undefined) process.env.EFK_HARNESS_ADAPTER = "none";

// Keep tests deterministic even when running inside a real harness process.
// Harness-specific tests set detector vars explicitly via withEnv fixtures.
delete process.env.CLAUDECODE;
delete process.env.HERMES_HOME;

export const fakePrompter = (answer: (prompt: string) => string, tty = true): Prompter => ({
  isInteractive: () => tty,
  ask: async (p) => answer(p),
});

export const env = (seq: number, event: EventName, over: Partial<Envelope> = {}): Envelope => ({
  ts: `2024-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
  seq,
  event,
  state_version: seq,
  v: 2,
  actor: { kind: "agent", id: "test", session: "s" },
  op_id: `op-${seq}`,
  parent_version: Math.max(0, seq - 1),
  attempt: null,
  duration_ms: null,
  plan_id: null,
  task_id: null,
  run_id: null,
  lineage_id: null,
  role: null,
  stage: null,
  tier: null,
  status: null,
  contract_sha256: null,
  harness: null,
  model: null,
  gate_status: null,
  error_code: null,
  missing_capability: null,
  artifacts_sha256: null,
  approved_via: null,
  quote_sha256: null,
  plan_body: null,
  plan_sha256: null,
  challenge_sha256: null,
  quote: null,
  skill_tier: null,
  skill_audit_verdict: null,
  skill_audit_reasons: null,
  merged_externally: null,
  head_matches: null,
  ...over,
});
/** Types back whatever phrase the challenge printed. */
export const echoPhrase = (p: string) => /phrase to confirm: (.*)\n/.exec(p)?.[1] ?? "";

export function mkCtx(over: Partial<Ctx> = {}): Ctx {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "efk-"));
  return {
    root,
    now: () => new Date(),
    prompter: fakePrompter(echoPhrase),
    expectVersion: null,
    harness: "test",
    model: null,
    actor: { kind: "agent", id: "test", session: "test-session" },
    opId: "",
    ...over,
  };
}

export async function cli(ctx: Ctx, ...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  try {
    return { code: await run(argv, ctx), out, err };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}
export const errCode = (r: { err: string }): string => (JSON.parse(r.err) as { error_code: string }).error_code;

export const FIXTURES = join(import.meta.dir, "e2e");
export function draft(ctx: Ctx, mod: (d: Record<string, unknown>) => void = () => {}): string {
  const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "software.yaml"), "utf8")) as Record<string, unknown>;
  mod(d);
  const dir = join(ctx.root, "draft");
  mkdirSync(dir, { recursive: true });
  cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
  const p = join(dir, "draft.json");
  writeFileSync(p, JSON.stringify(d));
  return p;
}
export function writePlan(ctx: Ctx, name = "plan.yaml", tweak: (s: string) => string = (s) => s): string {
  const p = join(ctx.root, name);
  writeFileSync(p, tweak(readFileSync(join(FIXTURES, "software-plan.yaml"), "utf8")));
  return p;
}
export const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;

/** The confirm token `efk pending --json` currently shows for one item. */
export async function confirmFor(ctx: Ctx, kind: "plan" | "release" | "role" | "workflow" | "lesson" | "blocked", id: string): Promise<string> {
  const r = await cli(ctx, "pending", "--json");
  const items = (JSON.parse(r.out) as { items: { kind: string; id: string; confirm: string }[] }).items;
  const hit = items.find((i) => i.kind === kind && i.id === id);
  if (!hit) throw new Error(`no pending ${kind} ${id}: ${r.out}${r.err}`);
  return hit.confirm;
}
