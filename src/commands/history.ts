import type { Ctx } from "../ctx";
import { readEvents } from "../events";

export type HistoryRow = {
  seq: number;
  ts: string;
  actor: string;
  event: string;
  plan_id: string | null;
  task_id: string | null;
  run_id: string | null;
  note: string;
};

function note(e: ReturnType<typeof readEvents>[number]): string {
  if (e.task_id) return `${e.event} ${e.task_id}`;
  if (e.plan_id) return `${e.event} ${e.plan_id}`;
  return e.event;
}

export function history(ctx: Ctx, filter: { taskId?: string; planId?: string }): HistoryRow[] {
  return readEvents(ctx)
    .filter((e) => (filter.taskId ? e.task_id === filter.taskId : true))
    .filter((e) => (filter.planId ? e.plan_id === filter.planId : true))
    .sort((a, b) => a.seq - b.seq)
    .map((e) => ({
      seq: e.seq,
      ts: e.ts,
      actor: `${e.actor?.kind ?? "agent"}:${e.actor?.id ?? "unknown"}/${e.actor?.session ?? "unknown"}`,
      event: e.event,
      plan_id: e.plan_id,
      task_id: e.task_id,
      run_id: e.run_id,
      note: note(e),
    }));
}

export function historyText(rows: readonly HistoryRow[]): string {
  return rows.map((r) => `${r.seq}\t${r.ts}\t${r.actor}\t${r.note}`).join("\n") + (rows.length ? "\n" : "");
}
