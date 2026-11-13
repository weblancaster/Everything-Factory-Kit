import { describe, expect, test } from "bun:test";
import { PAGE, defaultTab, releaseGateWaiting, renderRows, resolveDeepLink, type TabId } from "../src/watch/page";

type Row = {
  task_id: string;
  plan_id: string;
  tier: string;
  state_label: string;
  role: string;
  model: string | null;
  attempt: number;
  max_attempts: number;
  since: string;
  elapsed_ms: number;
  usual_ms: number | null;
  heartbeat_ms: number | null;
  look: "quiet" | "slow" | "blocked" | null;
  latest: string;
  pr: number | null;
  attempts: Array<"pass" | "fail" | "running">;
  build_ms?: number | null;
  verify_ms?: number | null;
};

const mkRow = (patch: Partial<Row>): Row => ({
  task_id: "t-1",
  plan_id: "p-1",
  tier: "FOUNDER",
  state_label: "Building",
  role: "engineer",
  model: "gpt-test",
  attempt: 1,
  max_attempts: 2,
  since: "2026-11-08T00:00:00.000Z",
  elapsed_ms: 60_000,
  usual_ms: 30_000,
  heartbeat_ms: 10_000,
  look: null,
  latest: "updated",
  pr: null,
  attempts: ["running"],
  build_ms: null,
  verify_ms: null,
  ...patch,
});

const emptyPipeline = () => ({
  planning: [] as Row[],
  producing: [] as Row[],
  verifying: [] as Row[],
  releasing: [] as Row[],
  released: [] as Row[],
});

describe("watch page", () => {
  test("AC-12 script parses", () => {
    const bodies = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(() => new Function(body)).not.toThrow();
  });

  test("AC-1 tabs and order", () => {
    const iMetrics = PAGE.indexOf('id="metrics"');
    const iTablist = PAGE.indexOf('role="tablist"');
    const iActivity = PAGE.indexOf('id="activity-card"');
    expect(iMetrics).toBeGreaterThan(-1);
    expect(iTablist).toBeGreaterThan(iMetrics);
    expect(iActivity).toBeGreaterThan(iTablist);

    const tabs = [...PAGE.matchAll(/<button role="tab"[^>]*>([^<]+)/g)].map((m) => (m[1] ?? "").trim());
    expect(tabs).toEqual(["Planning", "Producing", "Verifying", "Releasing", "Released"]);
    expect(PAGE).toContain("you approve");
    expect(PAGE).toContain("you release");
    for (const tab of ["planning", "producing", "verifying", "releasing", "released"]) {
      expect(PAGE).toContain(`id="panel-${tab}" role="tabpanel"`);
    }
  });

  test("AC-2 default tab", () => {
    const oneBlocked = emptyPipeline();
    oneBlocked.verifying.push(mkRow({ task_id: "verify-1", look: "blocked" }));
    expect(defaultTab({ pipeline: oneBlocked } as never)).toBe("verifying");

    const none = emptyPipeline();
    expect(defaultTab({ pipeline: none } as never)).toBe("producing");
  });

  test("AC-3 rows render and look flags", () => {
    const rows: Row[] = [
      mkRow({ task_id: "quiet-1", look: "quiet", heartbeat_ms: 40_000 }),
      mkRow({ task_id: "slow-1", look: "slow", elapsed_ms: 120_000, usual_ms: 40_000 }),
      mkRow({ task_id: "blocked-1", look: "blocked", state_label: "Blocked" }),
      mkRow({ task_id: "no-usual", usual_ms: null, look: null }),
    ];
    const html = renderRows("producing" as TabId, rows as never);
    expect(html).toContain("quiet-1");
    expect(html).toContain("slow-1");
    expect(html).toContain("blocked-1");
    expect(html).toContain("try 1/2");
    expect(html).toContain("usual —");
    expect(html).toContain("Quiet");
    expect(html).toContain("× usual");
    expect(html).toContain("Blocked");
  });

  test("AC-5 released rows show build/check and relative when", () => {
    const now = Date.now;
    Date.now = () => Date.parse("2026-11-08T02:00:00.000Z");
    try {
      const html = renderRows("released" as TabId, [
        mkRow({ task_id: "r1", state_label: "Released", since: "2026-11-08T01:00:00.000Z", build_ms: 273000, verify_ms: 77000, attempts: ["pass"] }),
        mkRow({ task_id: "r2", state_label: "Released", since: "2026-11-08T01:30:00.000Z", build_ms: null, verify_ms: null, attempts: ["pass"] }),
      ] as never);
      expect(html).toContain("build 4m 33s · check 1m 17s");
      expect(html).toContain("<td data-k=\"Time\">—</td>");
      expect(html).toContain("title=");
      expect(html).toContain("1h 0m ago");
    } finally {
      Date.now = now;
    }
  });

  test("AC-4 banner and AC-5 drawer", () => {
    expect(PAGE).toContain('id="needs"');
    expect(PAGE).toContain("n.title");
    expect(PAGE).toContain("n.reason");
    expect(PAGE).toContain("n.command");

    expect(PAGE).toContain('role="dialog"');
    expect(PAGE).toContain('aria-modal="true"');
    expect(PAGE).toContain('if (ev.key === "Escape") closeDrawer();');
    expect(PAGE).toContain("not run (L1 failed)");
  });

  test("AC-6 responsive css", () => {
    expect(PAGE).toContain("@media (max-width:760px)");
    expect(PAGE).toContain(".tab-strip-wrap");
    expect(PAGE).toContain("min-width:0");
    expect(PAGE).toContain("overflow-x:auto");
  });

  test("AC-7 release gate accepts human_release and founder_release", () => {
    expect(releaseGateWaiting([{ id: "human_release", waiting: ["t1"] }])).toEqual(["t1"]);
    expect(releaseGateWaiting([{ id: "founder_release", waiting: ["t2"] }])).toEqual(["t2"]);
    expect(releaseGateWaiting([])).toEqual([]);
  });

  test("AC-7b no external urls", () => {
    expect(PAGE).not.toMatch(/<link\s+rel="stylesheet"/i);
    expect(PAGE).not.toMatch(/@import/i);
    expect(PAGE).not.toMatch(/(?:src|href)="https?:\/\//i);
  });

  test("AC-8 size", () => {
    expect(Buffer.byteLength(PAGE, "utf8")).toBeLessThan(120000);
  });

  test("AC-9 metrics aria-describedby", () => {
    const refs = [...PAGE.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(refs.length).toBeGreaterThanOrEqual(5);
    for (const id of refs) expect(PAGE).toContain(`id="${id}"`);
  });

  test("AC-10 live appears exactly once in header", () => {
    const start = PAGE.indexOf("<header");
    const end = PAGE.indexOf("</header>");
    const header = PAGE.slice(start, end);
    expect((header.match(/>Live</g) || []).length).toBe(1);
  });

  test("AC-1 no literal arrow escapes", () => {
    expect(PAGE).not.toContain("\\u2192");
    expect(PAGE).toContain("claimed&rarr;submitted");
    expect(PAGE).toContain("submitted&rarr;verified");
  });

  test("AC-2 header count wording", () => {
    expect(PAGE).toContain('" planning \\u00B7 "');
    expect(PAGE).toContain('" producing \\u00B7 "');
    expect(PAGE).toContain('" verifying \\u00B7 "');
    expect(PAGE).toContain('" releasing \\u00B7 "');
    expect(PAGE).toContain('" released"');
  });

  test("AC-4 resolveDeepLink maps each kind", () => {
    const pipeline = emptyPipeline();
    pipeline.planning.push(mkRow({ task_id: "plan:p-pass" }));
    pipeline.releasing.push(mkRow({ task_id: "x.build", state_label: "Waiting for you" }));
    pipeline.releasing.push(mkRow({ task_id: "keep-aX", state_label: "Waiting for you" }));
    pipeline.verifying.push(mkRow({ task_id: "blocked-task", state_label: "Blocked", look: "blocked" }));
    const view = { pipeline } as never;

    expect(resolveDeepLink(view, "#open=plan:p-pass")).toEqual({ tab: "planning", rowId: "plan:p-pass", drawer: { type: "plan", id: "p-pass" }, focus: null, notice: null });
    expect(resolveDeepLink(view, "#open=release:x.build-a2")).toEqual({ tab: "releasing", rowId: "x.build", drawer: { type: "task", id: "x.build" }, focus: null, notice: null });
    expect(resolveDeepLink(view, "#open=release:keep-aX")).toEqual({ tab: "releasing", rowId: "keep-aX", drawer: { type: "task", id: "keep-aX" }, focus: null, notice: null });
    expect(resolveDeepLink(view, "#open=blocked:blocked-task")).toEqual({ tab: "verifying", rowId: "blocked-task", drawer: { type: "task", id: "blocked-task" }, focus: null, notice: null });
    expect(resolveDeepLink(view, "#open=paused:budget")).toEqual({ tab: null, rowId: null, drawer: null, focus: "daemon", notice: null });
    expect(resolveDeepLink(view, "#open=role:engineer")).toEqual({ tab: null, rowId: null, drawer: null, focus: "needs", notice: null });
    expect(resolveDeepLink(view, "#open=workflow:release-flow")).toEqual({ tab: null, rowId: null, drawer: null, focus: "needs", notice: null });
  });

  test("AC-5 resolveDeepLink stale/malformed + PAGE hash handlers", () => {
    const view = { pipeline: emptyPipeline() } as never;
    expect(resolveDeepLink(view, "#open=unknown:id")).toEqual({ tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." });
    expect(resolveDeepLink(view, "#open=bad")).toEqual({ tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." });
    expect(resolveDeepLink(view, "#open=release:not-here-a2")).toEqual({ tab: null, rowId: null, drawer: null, focus: null, notice: "This item is no longer waiting." });
    expect(PAGE).toContain('window.addEventListener("hashchange"');
    expect(PAGE).toContain("history.replaceState");
  });
});
