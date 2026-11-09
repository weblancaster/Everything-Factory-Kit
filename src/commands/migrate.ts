import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../ctx";
import { fpath } from "../ctx";
import { canonicalJson, replay } from "../replay";
import { readFormatVersion } from "../state";
import { upcastV1Event, validateEvent, validateEventV1, type Envelope } from "../events";
import { sha256 } from "../hash";

export function migrate(ctx: Ctx): { ok: true; noop?: boolean; backup?: string } {
  if (readFormatVersion(ctx) === 3) return { ok: true, noop: true };

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `.factory.bak-migrate-${ts}`;
  cpSync(fpath(ctx), join(ctx.root, backup), { recursive: true });

  const lines = readFileSync(fpath(ctx, "events.jsonl"), "utf8").split("\n").filter((l) => l.trim() !== "");
  const out: Envelope[] = [];
  const approvals = (() => {
    try {
      return JSON.parse(readFileSync(fpath(ctx, "approvals.json"), "utf8")) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  })();

  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const bad2 = validateEvent(parsed);
    if (!bad2) {
      out.push(parsed as Envelope);
      continue;
    }
    const bad1 = validateEventV1(parsed);
    if (bad1) throw new Error(`invalid v1 event: ${bad1}`);
    const seq = Number(parsed.seq);
    const ev = upcastV1Event(parsed, `migrated-${seq}`);
    if ((ev.event === "plan_added" || ev.event === "plan_revised") && ev.plan_id) {
      const pp = fpath(ctx, "plans", `${ev.plan_id}.yaml`);
      if (existsSync(pp)) {
        ev.plan_body = readFileSync(pp, "utf8");
        ev.plan_sha256 = sha256(ev.plan_body);
      }
    }
    if (ev.event === "plan_approved" && ev.plan_id) {
      const a = approvals.find((x) => x.plan_id === ev.plan_id);
      if (a) {
        ev.plan_sha256 = typeof a.plan_sha256 === "string" ? a.plan_sha256 : ev.plan_sha256;
        ev.challenge_sha256 = typeof a.challenge_sha256 === "string" ? a.challenge_sha256 : null;
        ev.approved_via = a.approved_via === "chat" || a.approved_via === "tty" ? a.approved_via : ev.approved_via;
        ev.quote = typeof a.quote === "string" ? a.quote : null;
        ev.quote_sha256 = typeof a.quote === "string" ? sha256(a.quote) : ev.quote_sha256;
      }
    }
    out.push(ev);
  }

  // If approvals claim a different sha than the latest logged plan and there is no logged revision after approval,
  // append a synthetic plan_revised so history explicitly records the mismatch.
  const byPlan = replay(out).plans;
  for (const [planId, p] of Object.entries(byPlan)) {
    if (!p.approved_sha256 || !p.latest_sha256 || p.approved_sha256 === p.latest_sha256) continue;
    const lastApproved = out.filter((e) => e.plan_id === planId && e.event === "plan_approved").at(-1)?.seq ?? 0;
    const lastRevised = out.filter((e) => e.plan_id === planId && (e.event === "plan_revised" || e.event === "plan_added")).at(-1)?.seq ?? 0;
    if (lastRevised > lastApproved) continue;
    const prev = out[out.length - 1];
    const seq = (prev?.seq ?? 0) + 1;
    const parent = prev?.state_version ?? 0;
    out.push({
      ts: ctx.now().toISOString(),
      seq,
      event: "plan_revised",
      state_version: seq,
      v: 2,
      actor: { kind: "agent", id: "migrate", session: "migrated" },
      op_id: `migrate-plan-revised-${planId}`,
      parent_version: parent,
      plan_id: planId,
      task_id: null,
      run_id: null,
      lineage_id: null,
      role: null,
      stage: null,
      tier: null,
      status: null,
      contract_sha256: null,
      harness: "migrate",
      model: null,
      gate_status: null,
      error_code: null,
      missing_capability: null,
      artifacts_sha256: null,
      approved_via: null,
      quote_sha256: null,
      plan_body: p.plan_body,
      plan_sha256: p.latest_sha256,
      challenge_sha256: null,
      quote: null,
      attempt: null,
      duration_ms: null,
      merged_externally: null,
      head_matches: null,
      skill_name: null,
      skill_source: null,
      skill_sha: null,
      skill_dir_sha256: null,
      skill_url: null,
      skill_note: null,
      prompt_sha256: null,
      prompt_body: null,
      skill_files: null,
      references: null,
    });
  }

  writeFileSync(fpath(ctx, "events.jsonl"), `${out.map((e) => JSON.stringify(e)).join("\n")}\n`);
  writeFileSync(fpath(ctx, "format"), "3\n");
  const b = replay(out);
  writeFileSync(fpath(ctx, "board.json"), canonicalJson(b));
  mkdirSync(fpath(ctx, "plans"), { recursive: true });
  for (const [id, p] of Object.entries(b.plans)) if (p.plan_body) writeFileSync(fpath(ctx, "plans", `${id}.yaml`), p.plan_body);
  const approvalsOut = Object.entries(b.plans)
    .filter(([, p]) => p.approved_sha256 && p.approved_at)
    .map(([plan_id, p]) => ({
      plan_id,
      plan_sha256: p.approved_sha256,
      approved_at: p.approved_at,
      challenge_sha256: p.challenge_sha256,
      approved_via: p.approved_via,
      quote: p.quote,
    }));
  writeFileSync(fpath(ctx, "approvals.json"), canonicalJson(approvalsOut));

  return { ok: true, backup };
}

export function migrateNeededFor(path: string): boolean {
  const formatPath = join(path, ".factory", "format");
  if (existsSync(formatPath)) return readFileSync(formatPath, "utf8").trim() !== "3";
  const log = join(path, ".factory", "events.jsonl");
  if (!existsSync(log)) return false;
  return readFileSync(log, "utf8").trim() !== "";
}
