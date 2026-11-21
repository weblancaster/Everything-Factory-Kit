import { Button } from "@/components/ds/Button";
import { SlideOver } from "@/components/shell/SlideOver";
import { releaseView, type SlideEntry } from "@/inbox";
import type { Overview, OverviewItem } from "@/overview";
import type { PlanShow } from "@/actions";
import { decisionParts, type DecisionActions, type DecisionDetails } from "./DecisionPane";
import { PlanFull } from "./Detail";
import type { Load } from "./TaskActions";

/**
 * The Inbox's one slide-over: the open decision, or a plan opened from a chip / "Open plan".
 * One SlideOver stays mounted while the stack changes, so focus returns to the opening row on close.
 */
export function InboxPanel({ data, now, stack, decision, details, actions, plan, onClose, onBack, onOpenPlan, onOpenDecision }: {
  data: Overview;
  now: Date;
  stack: SlideEntry[];
  decision: OverviewItem | null;
  details: DecisionDetails;
  actions: DecisionActions;
  plan: Load<PlanShow>;
  onClose: () => void;
  onBack: () => void;
  onOpenPlan: (planId: string) => void;
  onOpenDecision: (id: string) => void;
}) {
  const top = stack[stack.length - 1];
  if (!top) return null;
  const back = stack.length > 1 ? <Button onClick={onBack}>{stack[stack.length - 2].type === "plan" ? "Back to plan" : "Back to task"}</Button> : null;
  if (top.type === "plan") {
    const pending = data.off_path.find((b) => b.id === "needs_you")?.items.find((i) => i.id === `plan:${top.id}`);
    const title = plan.status === "ready" ? plan.data.title || top.id : data.plans?.[top.id]?.title || top.id;
    const footer = back || pending ? (
      <div className="flex gap-2">
        {pending && <Button variant="primary" className="flex-1" onClick={() => onOpenDecision(pending.id)}>Review approval…</Button>}
        {back}
      </div>
    ) : undefined;
    return (
      <SlideOver title={title} subtitle={<p className="m-0 truncate text-label text-ink-2">{`Plan · ${top.id}`}</p>} footer={footer} onClose={onClose}>
        <PlanFull show={plan} revising={data.plans?.[top.id]?.status === "revising" || data.off_path.some((b) => b.items.some((i) => i.id === `plan-blocked:${top.id}` && i.status === "revising"))} />
      </SlideOver>
    );
  }
  if (!decision) return null;
  const release = details.kind === "effect" && details.taskId.status === "ready" ? releaseView(data, details.taskId.data, now) : null;
  const p = decisionParts({ item: decision, details, actions, release, plans: data.plans, onOpenPlan });
  if (!p) return null;
  return <SlideOver title={p.title} subtitle={p.subtitle} footer={<>{p.footer}{back}</>} onClose={onClose}>{p.body}</SlideOver>;
}
