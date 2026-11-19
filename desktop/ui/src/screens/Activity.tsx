import type { Overview } from "@/overview";
import { ActivityList } from "./ActivityList";

/** Activity view (pure): every row of `recent[]`, no cap. */
export function ActivityView({ data, lastVisit, now }: { data?: Overview; lastVisit: string | null; now: Date }) {
  return (
    <>
      <header className="flex flex-col gap-0.5">
        <h1 className="m-0 text-title font-semibold leading-tight tracking-tight text-ink">Activity</h1>
        <p className="m-0 text-label text-ink-2">Task status changes, newest first</p>
      </header>
      {data ? <ActivityList recent={data.recent} lastVisit={lastVisit} now={now} grow /> : <p role="status" aria-busy="true" className="m-0 text-label text-ink-2">Loading activity</p>}
    </>
  );
}
