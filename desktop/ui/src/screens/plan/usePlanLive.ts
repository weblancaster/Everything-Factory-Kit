// Live data for the planning view: `plan show` (polled until the plan settles), its planner task
// (`ask-<id>.plan`) and its review task (`<id>.plan-review`). A missing task (plan added by hand,
// review off) is null, not an error; both are read again whenever the plan's status changes, so a
// task created after the first read still shows up.
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { runAction, type ActionError, type PlanShow, type TaskShow } from "@/actions";
import { plannerTaskId, reviewTaskId } from "@/planLifecycle";
import type { ActionsCtx } from "../NeedsYouActions";
import type { Load } from "../TaskActions";
import { liveLoad, MOVING, pollEvery, refreshErrorOf, staticTaskLive, useNow, useTaskLive, useTimed, type TaskLive } from "../task/useTaskLive";

export type PlanLive = {
  planId: string;
  /** PLAN_NOT_FOUND while the planner is still drafting. */
  plan: Load<PlanShow>;
  planner: TaskLive | null;
  review: TaskLive | null;
  now: string;
  /** The last refresh of `plan show` failed; `plan` still holds the last good read. */
  refreshError: ActionError | null;
};

/** Settled: rejected, or approved with every task released. */
export const planSettled = (p?: PlanShow) => !!p && (p.status === "rejected" || (p.status === "approved" && p.plan.tasks.every((t) => p.tasks?.[t.id] === "released")));
const missing = (l: TaskLive) => l.show.status === "error" && l.show.error.code === "TASK_NOT_FOUND";

export function usePlanLive(ctx: ActionsCtx, planId: string, opts: { enabled?: boolean } = {}): PlanLive {
  const enabled = (opts.enabled ?? true) && planId !== "";
  const { cost, timed } = useTimed();
  const plan = useQuery({
    queryKey: ["plan-show", ctx.factory, planId],
    queryFn: () => timed(() => runAction(ctx.call, ctx.factory, ["plan", "show", planId]) as Promise<PlanShow>),
    enabled,
    retry: 0,
    refetchInterval: (q) => (planSettled(q.state.data) ? false : pollEvery(cost.current)),
  });
  const planner = useTaskLive(ctx, plannerTaskId(planId), { enabled });
  const review = useTaskLive(ctx, reviewTaskId(planId), { enabled: enabled && !!plan.data });
  const status = plan.data?.status ?? "";
  const seen = useRef(status);
  useEffect(() => {
    if (seen.current === status) return;
    seen.current = status;
    if (enabled) {
      planner.reload();
      review.reload();
    }
  }, [status, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  const moving = !planSettled(plan.data) || [planner, review].some((l) => l.show.status === "ready" && MOVING.has(l.show.data.status));
  const now = useNow(enabled && moving);
  return { planId, plan: liveLoad(plan), planner: missing(planner) ? null : planner, review: missing(review) ? null : review, now, refreshError: refreshErrorOf(plan) };
}

/** A fixed PlanLive (previews, tests). */
export function staticPlanLive(planId: string, plan: Load<PlanShow>, planner: TaskShow | null, review: TaskShow | null, now = "2026-11-17T20:30:00Z"): PlanLive {
  return { planId, plan, planner: planner && staticTaskLive(planner, {}, [], now), review: review && staticTaskLive(review, {}, [], now), now, refreshError: null };
}
