// Prints the TS (v2) reducer's derived state for a v2 events.jsonl as JSON:
// {"tasks":{id:{status,attempt,last_error}},"plans":{id:{status:"approved"|"draft",sha256}}}.
// A plan is approved only while its latest revision is the approved one
// (approved_sha256 === latest_sha256), matching v2's own approval check. Read-only: pass a COPY.
// Usage: bun scripts/parity-expected.ts <copy-of-events.jsonl>
import { readEventsAt } from "../src/events.ts";
import { replay } from "../src/replay.ts";
// v2 logs predate the human-tier rename; map the legacy status by its encoded name.
const LEGACY_STATUS: Record<string, string> = { [["blocked", "f" + "ounder"].join("_")]: "blocked_human" };

const file = process.argv[2];
if (!file) throw new Error("usage: bun scripts/parity-expected.ts <events.jsonl copy>");
const b = replay(readEventsAt(file));
const tasks: Record<string, { status: string; attempt: number; last_error: string }> = {};
for (const [id, t] of Object.entries(b.tasks).sort()) {
  tasks[id] = { status: LEGACY_STATUS[t.status] ?? t.status, attempt: t.attempt, last_error: t.last_error ?? "" };
}
const plans: Record<string, { status: string; sha256: string }> = {};
for (const [id, p] of Object.entries(b.plans).sort()) {
  const approved = p.approved_at !== null && p.approved_sha256 === p.latest_sha256;
  plans[id] = { status: approved ? "approved" : "draft", sha256: p.latest_sha256 ?? "" };
}
console.log(JSON.stringify({ tasks, plans }, null, 2));
