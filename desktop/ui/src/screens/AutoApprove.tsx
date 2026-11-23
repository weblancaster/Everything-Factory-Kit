import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";
import { NativeSelect } from "@/components/ui/native-select";
import {
  CEILINGS, autoApproveArgv, autoApproveVisible, createAutoApproveFlow, defaultCeiling, normalizeError,
  type AutoApprovePreview, type Ceiling, type TaskAutoApprove,
} from "@/actions";
import { ErrorLine, useStore, type ActionsCtx } from "./NeedsYouActions";

const isCeiling = (c: string | undefined): c is Ceiling => CEILINGS.some((k) => k === c);

/** Pure body (testable without a query): the control for one preview and the task's current flag. */
export function AutoApproveView({ preview, current, state, ceiling, onCeiling, onToggle, onConfirm, onCancel }: {
  preview: AutoApprovePreview;
  current?: TaskAutoApprove;
  state: ReturnType<typeof createAutoApproveFlow>["store"] extends { get: () => infer S } ? S : never;
  ceiling: Ceiling;
  onCeiling: (c: Ceiling) => void;
  onToggle: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const closed = preview.closed || current?.closed === true;
  const on = current?.enabled === true;
  const forced = preview.kinds_forced_false ?? [];
  const saving = state.status === "saving";
  return (
    <section aria-label="Auto-approve" className="flex flex-col gap-2 rounded-md border border-line p-3">
      <h3 className="m-0 text-label font-semibold text-ink">Auto-approve this task</h3>
      <p className="m-0 text-label text-ink-2">
        {on ? `On: agents may self-approve up to ${current?.ceiling ?? "reversible"} effects.` : "Off: every effect on this task waits for you."}
        {closed && " Task is closed."}
      </p>
      {forced.length > 0 && <p className="m-0 text-caption text-ink-2">{`Always needs you: ${forced.join(", ")}.`}</p>}
      {!on && (
        <label className="flex items-center gap-2 text-label text-ink">
          Up to
          <NativeSelect
            aria-label="Auto-approve ceiling"
            className="h-8 w-auto text-label"
            value={ceiling}
            disabled={closed || saving || state.status === "confirm"}
            onChange={(e) => { const v = e.target.value; if (isCeiling(v)) onCeiling(v); }}
          >
            {CEILINGS.map((c) => <option key={c} value={c}>{c}</option>)}
          </NativeSelect>
        </label>
      )}
      {state.status === "confirm" ? (
        <div className="flex flex-col gap-2">
          {state.notice && <p role="alert" className="m-0 text-caption text-bad-ink">{state.notice}</p>}
          <p role="status" className="m-0 text-label text-ink">{state.what}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={onConfirm}>Confirm</Button>
            <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button size="sm" variant={on ? "secondary" : "primary"} disabled={closed} loading={saving} onClick={onToggle}>
            {on ? "Turn off" : "Turn on"}
          </Button>
          {saving && <span role="status" className="text-caption text-ink-2">Saving</span>}
        </div>
      )}
      {state.status === "error" && <ErrorLine error={state.error} />}
    </section>
  );
}

/** Task detail control. Previews when the task opens; hidden when every kind is already globally on. */
export function AutoApprove({ ctx, taskId, current, onChanged }: { ctx: ActionsCtx; taskId: string; current?: TaskAutoApprove; onChanged: () => Promise<unknown> | void }) {
  const q = useQuery({
    queryKey: ["task-auto-approve", ctx.factory, taskId],
    queryFn: () => ctx.call("run_action", { id: ctx.factory, argv: autoApproveArgv(taskId, true, "reversible") }) as Promise<AutoApprovePreview>,
  });
  const refetch = q.refetch;
  const flow = useMemo(() => createAutoApproveFlow(ctx.call, ctx.factory, taskId, async () => { await refetch(); await onChanged(); }), [ctx.call, ctx.factory, taskId, refetch, onChanged]);
  const state = useStore(flow.store);
  const [picked, setPicked] = useState<Ceiling | null>(null);
  useEffect(() => { setPicked(null); }, [taskId]);
  if (q.isPending) return <p role="status" className="m-0 flex items-center gap-2 text-label text-ink-2"><Spinner size="sm" decorative />Loading auto-approve</p>;
  if (q.error) return <ErrorLine error={normalizeError(q.error)} />;
  const preview = q.data;
  if (!preview || !autoApproveVisible(preview)) return null;
  const on = current?.enabled === true;
  const ceiling = picked ?? (isCeiling(current?.ceiling) ? current.ceiling : defaultCeiling(preview));
  return (
    <AutoApproveView
      preview={preview} current={current} state={state} ceiling={ceiling}
      onCeiling={setPicked} onCancel={flow.cancel} onConfirm={() => void flow.confirm()}
      onToggle={() => void flow.preview(!on, ceiling)}
    />
  );
}
