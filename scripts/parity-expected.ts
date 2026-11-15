// Prints the TS (v2) reducer's derived statuses for a v2 events.jsonl as JSON:
// {"tasks":{id:status},"plans":{id:"approved"|"draft"}}. Read-only: pass a COPY of the log.
// Usage: bun scripts/parity-expected.ts <copy-of-events.jsonl>
import { readEventsAt } from "../src/events.ts";
import { replay } from "../src/replay.ts";

const file = process.argv[2];
if (!file) throw new Error("usage: bun scripts/parity-expected.ts <events.jsonl copy>");
const b = replay(readEventsAt(file));
const tasks: Record<string, string> = {};
for (const [id, t] of Object.entries(b.tasks).sort()) tasks[id] = t.status === "blocked_founder" ? "blocked_human" : t.status;
const plans: Record<string, string> = {};
for (const [id, p] of Object.entries(b.plans).sort()) plans[id] = p.approved_at ? "approved" : "draft";
console.log(JSON.stringify({ tasks, plans }, null, 2));
