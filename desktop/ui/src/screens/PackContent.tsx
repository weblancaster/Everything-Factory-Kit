import type { ReactNode } from "react";
import { Panel } from "@/components/ds/Panel";
import type { Pack, PackStep, PackWorkflow } from "@/market";

/** The parts of a step's second line that are set, in the plan's order. */
export function stepDetails(s: PackStep): string[] {
  return [
    s.inputs?.length ? `Needs: ${s.inputs.join(", ")}` : "",
    s.outputs?.length ? `Makes: ${s.outputs.join(", ")}` : "",
    s.tool ? `Tool: ${s.tool}` : "",
    s.human_decides === true ? "You decide" : s.human_decides === false ? "EFK does it" : "",
  ].filter(Boolean);
}

const List = ({ items }: { items: string[] }) => (
  <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-body text-ink">
    {items.map((t, i) => <li key={i} className="break-words">{t}</li>)}
  </ul>
);

function Workflow({ w }: { w: PackWorkflow }) {
  const starts = [`Starts: ${w.trigger}`, w.schedule ? `Runs: ${w.schedule}` : ""].filter(Boolean).join(" · ");
  const ends = [w.checked_by ? `Checked by: ${w.checked_by}` : "", w.ships_to ? `Ships to: ${w.ships_to}` : ""].filter(Boolean).join(" · ");
  return (
    <div data-pack-workflow={w.id} className="flex min-w-0 flex-col gap-1">
      <p className="m-0 break-words text-body font-semibold text-ink">{w.name}</p>
      <p className="m-0 break-words text-label text-ink-2">{starts}</p>
      <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-body text-ink">
        {w.steps.map((s, i) => {
          const d = stepDetails(s);
          return (
            <li key={i} className="break-words">
              {s.do}
              {d.length > 0 && <span className="block text-label text-ink-2">{d.join(" · ")}</span>}
            </li>
          );
        })}
      </ol>
      {ends && <p className="m-0 break-words text-label text-ink-2">{ends}</p>}
      <p className="m-0 break-words text-label text-ink-2">{`Done when: ${w.done_when}`}</p>
    </div>
  );
}

/**
 * Every line a pack can carry. The pack page and the Share sheet both render this, so what an author
 * reviews is exactly what is published and what an installer reads.
 */
export function PackContent({ pack }: { pack: Pack }): ReactNode {
  const never = pack.never_without_me ?? [];
  const constraints = pack.constraints ?? [];
  return (
    <div data-pack-content className="@container flex min-w-0 flex-col gap-4">
      {/* Two columns only when this box is wide (the pack page); the Share sheet's 432 px stays one column. */}
      <div className="grid min-w-0 grid-cols-1 gap-4 @xl:grid-cols-2">
        <Panel title="Goals"><List items={pack.goals} /></Panel>
        {never.length > 0 && <Panel title="Never without asking"><List items={never} /></Panel>}
        {constraints.length > 0 && <Panel title="Constraints"><List items={constraints} /></Panel>}
      </div>
      <Panel title="Workflows">
        {pack.workflows.map((w) => <Workflow key={w.id} w={w} />)}
      </Panel>
    </div>
  );
}
