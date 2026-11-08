import { describe, expect, test } from "bun:test";
import { PAGE, STATUS_LABELS, defaultTab, renderRows } from "../src/watch/page";

describe("watch page", () => {
  test("exports status labels map", () => {
    expect(STATUS_LABELS).toMatchObject({
      queued: "queued",
      claimed: "building",
      submitted: "checking",
      verified_pass: "passed checks",
      verified_fail: "failed checks",
      blocked: "needs you",
      blocked_founder: "needs you",
      released: "shipped",
    });
  });

  test("tabs and order: metrics -> pipeline -> activity, with gates and tabpanels", () => {
    const iMetrics = PAGE.indexOf('id="metrics"');
    const iTabs = PAGE.indexOf('role="tablist"');
    const iActivity = PAGE.indexOf('aria-label="Activity"');
    expect(iMetrics).toBeGreaterThan(-1);
    expect(iTabs).toBeGreaterThan(iMetrics);
    expect(iActivity).toBeGreaterThan(iTabs);

    expect(PAGE).toContain("tab-planning");
    expect(PAGE).toContain("tab-producing");
    expect(PAGE).toContain("tab-verifying");
    expect(PAGE).toContain("tab-releasing");
    expect(PAGE).toContain("tab-released");
    expect(PAGE).toContain("you approve");
    expect(PAGE).toContain("you release");
    expect(PAGE).toContain('id="panel-planning" role="tabpanel"');
    expect(PAGE).toContain('id="panel-producing" role="tabpanel"');
    expect(PAGE).toContain('id="panel-verifying" role="tabpanel"');
    expect(PAGE).toContain('id="panel-releasing" role="tabpanel"');
    expect(PAGE).toContain('id="panel-released" role="tabpanel"');
  });

  test("defaultTab picks first look/waiting tab, otherwise producing", () => {
    const make = (pipeline: Record<string, unknown[]>) => ({ pipeline } as any);
    expect(
      defaultTab(
        make({
          planning: [],
          producing: [],
          verifying: [{ look: "blocked", state_label: "Blocked" }],
          releasing: [],
          released: [],
        }),
      ),
    ).toBe("verifying");

    expect(defaultTab(make({ planning: [], producing: [], verifying: [], releasing: [], released: [] }))).toBe("producing");
  });

  test("renderRows includes task ids, attempts, usual dash, and look text", () => {
    const rows = [
      {
        task_id: "task-a",
        plan_id: "p1",
        tier: "FOUNDER",
        state_label: "Checking",
        role: "reviewer",
        model: "gpt-x",
        attempt: 1,
        max_attempts: 2,
        since: "2026-11-08T00:00:00.000Z",
        elapsed_ms: 10_000,
        usual_ms: null,
        heartbeat_ms: 190_000,
        look: "quiet",
        latest: "tail line",
        pr: null,
        attempts: [],
      },
      {
        task_id: "task-b",
        plan_id: "p1",
        tier: "FOUNDER",
        state_label: "Checking",
        role: "reviewer",
        model: "gpt-x",
        attempt: 1,
        max_attempts: 2,
        since: "2026-11-08T00:00:00.000Z",
        elapsed_ms: 400_000,
        usual_ms: 100_000,
        heartbeat_ms: 10_000,
        look: "slow",
        latest: "tail line",
        pr: null,
        attempts: [],
      },
      {
        task_id: "task-c",
        plan_id: "p1",
        tier: "FOUNDER",
        state_label: "Blocked",
        role: "reviewer",
        model: "gpt-x",
        attempt: 1,
        max_attempts: 2,
        since: "2026-11-08T00:00:00.000Z",
        elapsed_ms: 400_000,
        usual_ms: 100_000,
        heartbeat_ms: 10_000,
        look: "blocked",
        latest: "tail line",
        pr: null,
        attempts: [],
      },
    ] as any;

    const out = renderRows("verifying", rows);
    expect(out).toContain("task-a");
    expect(out).toContain("try 1/2");
    expect(out).toContain("usual —");
    expect(out).toContain("Quiet");
    expect(out).toContain("× usual");
    expect(out).toContain("Blocked");
  });

  test("needs-you item includes title reason command and hides when empty", () => {
    expect(PAGE).toContain("n.title");
    expect(PAGE).toContain("n.reason");
    expect(PAGE).toContain("n.command");
    expect(PAGE).toContain("v.needs_you.length===0");
  });

  test("drawer accessibility and l2 failed text", () => {
    expect(PAGE).toContain('role="dialog"');
    expect(PAGE).toContain('aria-modal="true"');
    expect(PAGE).toContain("if(e.key==='Escape'");
    expect(PAGE).toContain("not run (L1 failed)");
  });

  test("responsive CSS and tab strip scroll", () => {
    expect(PAGE).toContain("@media (max-width:760px)");
    expect(PAGE).toContain(".prow { grid-template-columns:minmax(0,1fr); }");
    expect(PAGE).toContain("min-width:0");
    expect(PAGE).toContain("overflow-x:auto");
  });

  test("no external assets", () => {
    expect(PAGE).not.toContain("<link rel=\"stylesheet\"");
    expect(PAGE).not.toContain("@import");
    expect(PAGE).not.toMatch(/(?:src|href)="https?:\/\//);
  });

  test("size under 120kb", () => {
    expect(Buffer.byteLength(PAGE, "utf8")).toBeLessThan(120_000);
  });

  test("metric cards aria-describedby ids exist", () => {
    const ids = [...PAGE.matchAll(/id="(m-[^"]+-desc)"/g)].map((m) => m[1]);
    const refs = [...PAGE.matchAll(/aria-describedby="(m-[^"]+-desc)"/g)].map((m) => m[1]);
    expect(refs.length).toBe(5);
    for (const ref of refs) expect(ids).toContain(ref);
  });

  test("Live appears exactly once", () => {
    const count = (PAGE.match(/>Live</g) || []).length;
    expect(count).toBe(1);
  });
});
