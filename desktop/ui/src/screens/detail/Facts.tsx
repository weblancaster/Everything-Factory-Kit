import type { FactGroup } from "@/taskFacts";

/** A detail page's facts under the CTAs (task, plan, decision): one titled group each, a <dl> of label → value rows. */
export function Facts({ groups }: { groups: FactGroup[] }) {
  return (
    <>
      {groups.map((g) => (
        <section key={g.title} data-facts-group={g.title} className="flex flex-col gap-2 border-b border-line pb-4 last:border-b-0 last:pb-0">
          <h3 className="m-0 text-label font-semibold text-ink">{g.title}</h3>
          <dl className="m-0 flex flex-col gap-1.5">
            {g.rows.map((r) => (
              <div key={r.label} data-fact-row={r.label} className="flex min-w-0 items-baseline gap-3 text-label">
                <dt className="shrink-0 text-ink-2">{r.label}</dt>
                <dd className="m-0 ml-auto min-w-0 break-words text-right tabular-nums text-ink">{r.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </>
  );
}
