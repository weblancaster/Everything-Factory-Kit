import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { ConfirmDialog, CancelTask, ItemActions } from "./NeedsYouActions";
import { ControlsView } from "./FactoryControls";
import { RoutineSheetView } from "./Routines";
import { emptyForm } from "../routines";
import { ConfigView } from "./Config";
import { previewConfig } from "./config.fixtures";
import { NewRequestView } from "./NewRequest";
import { EfkSyncNoticeView } from "../efkUpdate";
import { DecisionPageView } from "./DecisionPane";
import { taskLiveOf } from "./task/useTaskLive";
import type { Call } from "../actions";
import { rowActionsFor } from "../inbox";

/** data-variant of the first <button> whose text is exactly `label`. */
export function variantOf(out: string, label: string): string | undefined {
  for (const m of out.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) {
    if (m[2].replace(/<[^>]+>/g, "").trim() === label) return m[1].match(/data-variant="([^"]+)"/)?.[1];
  }
  return undefined;
}
const ctx = { call: (async () => null) as Call, factory: "f", onDone: () => undefined };
const idle = { status: "idle" } as never;

test("ConfirmDialog tone: destructive by default, neutral when asked", () => {
  const d = html(<ConfirmDialog title="Cancel t1?" confirmLabel="Cancel" state={idle} run={() => {}} onClose={() => {}} />);
  expect(variantOf(d, "Cancel")).toBe("destructive");
  expect(variantOf(d, "No")).toBe("secondary");
  const n = html(<ConfirmDialog tone="neutral" title="Go?" confirmLabel="Go" state={idle} run={() => {}} onClose={() => {}} />);
  expect(variantOf(n, "Go")).toBe("primary");
});
test("Cancel trigger and Reject quick actions are destructive-outline", () => {
  expect(variantOf(html(<CancelTask ctx={ctx} taskId="t1" status="blocked" />), "Cancel")).toBe("destructive-outline");
  expect(variantOf(html(<ItemActions ctx={ctx} item={{ id: "p", kind: "plan", title: "p" }} />), "Reject")).toBe("destructive-outline");
});
test("FactoryControls: Uninstall daemon trigger outline; Turn on opener neutral", () => {
  const out = html(<ControlsView ctx={ctx} controls={{ daemon: { installed: true, running: true }, killswitch: false, maxWorkers: 2 }} />);
  expect(variantOf(out, "Uninstall daemon")).toBe("destructive-outline");
  expect(variantOf(out, "Turn on")).toBe("secondary");
});
test("Routines: form Cancel neutral, Remove task outline", () => {
  const form = { ...emptyForm("engineer"), tasks: [{ id: "a", role: "engineer", description: "", after: "" }, { id: "b", role: "engineer", description: "", after: "" }] };
  const out = html(<RoutineSheetView mode="new" form={form} roles={["engineer"]} zone="UTC" />);
  expect(variantOf(out, "Cancel")).toBe("secondary");
  expect(variantOf(out, "Remove task a")).toBe("destructive-outline");
});
test("Config Discard is destructive-outline", () => {
  expect(variantOf(html(<ConfigView factoryId="f1" {...previewConfig("edit")} />), "Discard")).toBe("destructive-outline");
});
test("NewRequest Discard draft is ghost, never destructive", () => {
  const out = html(<NewRequestView factoryId="f1" text="x" planId="" phase={{ kind: "editing" }} hasPlanRole daemon="running" portal={false} />);
  expect(variantOf(out, "Discard draft")).toBe("ghost");
});
test("sync Dismiss stays neutral", () => {
  expect(variantOf(html(<EfkSyncNoticeView sync={{ state: "failed", code: "X", message: "m" }} />), "Dismiss")).toBe("ghost");
});
test("DecisionPane secondary Reject / Cancel are destructive-outline", () => {
  const acts = { busy: false, onPrimary: () => {}, onSecondary: () => {} };
  const pane = (kind: string, details: unknown) => html(<DecisionPageView item={{ id: "x", kind, title: "x", task_id: "t1", status: "blocked" } as never} details={details as never} actions={acts as never} top={null} />);
  expect(variantOf(pane("plan", { kind: "plan", binding: { status: "loading" } }), "Reject")).toBe("destructive-outline");
  expect(variantOf(pane("task", { kind: "task", live: taskLiveOf({ status: "loading" }) }), "Cancel")).toBe("destructive-outline");
});

test("DecisionPane Run autonomously is secondary, never destructive", () => {
  const out = html(<DecisionPageView item={{ id: "plan:x", kind: "plan", title: "x", status: "reviewed", since: null } as never} details={{ kind: "plan", binding: { status: "loading" } } as never} actions={{ busy: false }} top={null} />);
  expect(variantOf(out, "Run autonomously")).toBe("secondary");
});
test("Approve is never red", () => {
  const acts = { busy: false, onPrimary: () => {}, onSecondary: () => {} };
  const out = html(<DecisionPageView item={{ id: "x", kind: "effect", title: "x" } as never} details={{ kind: "item" } as never} actions={acts as never} top={null} />);
  expect(variantOf(out, "Approve")).toBe("primary");
  expect(rowActionsFor("effect").filter((a) => a.label === "Approve" && a.variant.startsWith("destructive"))).toEqual([]);
});
