import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import type { Binding } from "@/actions";
import { decisionParts, decisionRelease } from "./DecisionPane";
import { FULL } from "./overview.fixtures";
import { taskLiveOf } from "./task/useTaskLive";
import { approvalBlockReason } from "./NeedsYouActions";

const item = (kind: string, extra: Record<string, string> = {}) => ({ id: `${kind}:x`, kind, title: "T", status: "s", since: null, ...extra });

test("parts: extras hold the note, log line and error but not the evidence; footer has no Esc hint", () => {
  const p = decisionParts({ item: item("plan-stuck", { task_id: "x.plan-review", error_code: "NO_RESULT", log_line: "no credentials" }), details: { kind: "task", live: taskLiveOf({ status: "loading" }) }, actions: { busy: false, error: { code: "E_X", message: "m" } } })!;
  const extras = html(<>{p.extras}</>);
  expect(extras).toContain("no credentials");
  expect(extras).toContain("Review stuck · NO_RESULT");
  expect(extras).toContain("E_X");
  expect(extras).not.toContain("Loading task");
  expect(html(<>{p.evidence}</>)).toContain("Loading task");
  expect(html(<>{p.footer}</>)).not.toContain("Esc to close");
  expect(html(<>{p.footer}</>)).toContain("Retry review");
});

test("binding part: non-ready states keep Reload / Retry; a ready plan names what Approve binds to; not in body", () => {
  const planItem = item("plan");
  const ready: Binding = { status: "ready", token: "t", details: { kind: "plan", show: { title: "Billing", revision: 2, plan: { id: "billing", tasks: [] }, review: { verdict: "PASS" } } } };
  const part = (b: Binding) => html(<>{decisionParts({ item: planItem, details: { kind: "plan", binding: b }, actions: { busy: false } })!.binding}</>);
  expect(part({ status: "changed" })).toContain("changed while you were reading it");
  expect(part({ status: "changed" })).toContain(">Reload<");
  expect(part({ status: "error", error: { code: "ACTION_GONE", message: "gone" } })).toContain(">Retry<");
  expect(part(ready)).toContain("Approves Billing revision 2 as reviewed: PASS");
  expect(html(<>{decisionParts({ item: planItem, details: { kind: "plan", binding: ready }, actions: { busy: false } })!.body}</>)).not.toContain("Approves Billing");
  expect(decisionParts({ item: item("effect"), details: { kind: "item" }, actions: { busy: false } })!.binding).toBeNull();
});

test("decisionRelease: only an effect decision whose task is ready carries release evidence", () => {
  const now = new Date("2026-11-17T23:51:26Z");
  expect(decisionRelease(FULL, { kind: "effect", taskId: { status: "ready", data: "self.t102" } }, now)?.item.id).toBe("self.t102");
  expect(decisionRelease(FULL, { kind: "effect", taskId: { status: "loading" } }, now)).toBeNull();
  expect(decisionRelease(FULL, { kind: "item" }, now)).toBeNull();
});

test("I-5 in the approval modal: a plan needs review PASS; the reason is shown", async () => {
  const plan = (verdict?: string): Binding => ({ status: "ready", token: "t", details: { kind: "plan", show: { title: "P", plan: { id: "p", tasks: [] }, review: verdict ? { verdict } : undefined } } });
  expect(approvalBlockReason(plan("PASS"))).toBeNull();
  expect(approvalBlockReason(plan("BLOCK"))).toBe("The review is BLOCK, so this plan can't be approved. Open Details to revise or reject it.");
  expect(approvalBlockReason(plan())).toBe("The review is missing, so this plan can't be approved. Open Details to revise or reject it.");
  expect(approvalBlockReason({ status: "loading" })).toBeNull();
  expect(approvalBlockReason({ status: "ready", token: "t", details: { kind: "config", changes: [] } })).toBe("Nothing to apply: the change list is empty.");
  const src = await Bun.file(new URL("./NeedsYouActions.tsx", import.meta.url)).text();
  expect(src).toContain("disabled={!canApproveDecision(b)}");
  expect(src).not.toContain("disabled={!canApprove(b)}");
});
