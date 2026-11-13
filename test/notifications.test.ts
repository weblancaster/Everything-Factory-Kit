import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatNotifications, notifications } from "../src/commands/notifications";
import { pending } from "../src/commands/pending";
import { fpath } from "../src/ctx";
import { sha256 } from "../src/hash";
import { cli, draft, env, mkCtx } from "./helpers";

type FixtureOpts = {
  blockedReason: string;
  withBudgetLimits: boolean;
};

async function setupFixture(opts: FixtureOpts) {
  const ctx = mkCtx({ now: () => new Date("2024-01-01T12:00:00.000Z") });
  const init = await cli(ctx, "init", "--from", draft(ctx));
  expect(init.code).toBe(0);

  const config = {
    name: "notify-test",
    approval: "chat",
    roles: [
      { id: "tech-lead", stage: "PLAN" },
      { id: "engineer", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ],
    checks: [{ id: "pr-gates", kind: "script", command: "true", timeout_sec: 30, file: "checks/pr-gates.ts" }],
    budgets: {
      claim_ttl_sec: 3600,
      ...(opts.withBudgetLimits ? { daily_usd: 5, weekly_usd: 20 } : {}),
    },
    plan_review: {
      required: true,
      adapter: "reviewer-adapter",
      max_rounds: 2,
      lenses: [{ id: "readiness", standard: "builtin:readiness" }],
    },
    adapters: {
      "reviewer-adapter": { mode: "run", model: "review-model", worker_cmd: "true" },
    },
    tiers: { rules: [{ match: { role: "engineer" }, min_tier: "FOUNDER" }] },
    release: { command: "true" },
  };
  writeFileSync(fpath(ctx, "efk.yaml"), JSON.stringify(config, null, 2));

  mkdirSync(fpath(ctx, "roles"), { recursive: true });
  mkdirSync(fpath(ctx, "workflows"), { recursive: true });
  writeFileSync(fpath(ctx, "roles", "engineer.md"), "updated engineer prompt\n");
  writeFileSync(fpath(ctx, "workflows", "release-flow.md"), "updated workflow\n");
  utimesSync(fpath(ctx, "roles", "engineer.md"), new Date("2026-01-03T08:00:00.000Z"), new Date("2026-01-03T08:00:00.000Z"));
  utimesSync(fpath(ctx, "workflows", "release-flow.md"), new Date("2026-01-03T09:00:00.000Z"), new Date("2026-01-03T09:00:00.000Z"));

  const planPassBody = "tier: HUMAN\ntasks: []\n";
  const planCapBody = "tier: HUMAN\ntasks: []\n#cap\n";
  const planPassSha = sha256(planPassBody);
  const planCapSha = sha256(planCapBody);
  const oldRoleBody = "approved engineer prompt\n";
  const oldWorkflowBody = "approved workflow\n";

  const events = [
    env(1, "plan_added", { plan_id: "plan-pass", plan_body: planPassBody, plan_sha256: planPassSha, tier: "FOUNDER", cost_usd: 6 }),
    env(2, "plan_reviewed", { plan_id: "plan-pass", reviewed_sha256: planPassSha, review_verdict: "pass", reviewer_model: "review-model", note_count: 1 }),

    env(3, "plan_added", { plan_id: "plan-cap", plan_body: planCapBody, plan_sha256: planCapSha, tier: "FOUNDER" }),
    env(4, "plan_reviewed", { plan_id: "plan-cap", reviewed_sha256: planCapSha, review_verdict: "fail", reviewer_model: "review-model", note_count: 1 }),
    env(5, "plan_reviewed", { plan_id: "plan-cap", reviewed_sha256: planCapSha, review_verdict: "fail", reviewer_model: "review-model", note_count: 1 }),

    env(6, "task_queued", { task_id: "task-rel-pr", plan_id: "plan-pass", role: "engineer", stage: "PRODUCE", tier: "HUMAN", status: "queued", attempt: 1 }),
    env(7, "claimed", { task_id: "task-rel-pr", plan_id: "plan-pass", run_id: "rel-pr-a1", role: "engineer", stage: "PRODUCE", tier: "HUMAN", status: "claimed", attempt: 1 }),
    env(8, "submitted", { task_id: "task-rel-pr", plan_id: "plan-pass", run_id: "rel-pr-a1", role: "engineer", stage: "VERIFY", tier: "HUMAN", status: "submitted", attempt: 1 }),
    env(9, "verified_pass", { task_id: "task-rel-pr", plan_id: "plan-pass", run_id: "rel-pr-a1", role: "reviewer", stage: "VERIFY", tier: "HUMAN", status: "verified_pass", attempt: 1 }),

    env(10, "task_queued", { task_id: "task-rel-out", plan_id: "plan-pass", role: "engineer", stage: "PRODUCE", tier: "HUMAN", status: "queued", attempt: 1 }),
    env(11, "claimed", { task_id: "task-rel-out", plan_id: "plan-pass", run_id: "rel-out-a1", role: "engineer", stage: "PRODUCE", tier: "HUMAN", status: "claimed", attempt: 1 }),
    env(12, "submitted", { task_id: "task-rel-out", plan_id: "plan-pass", run_id: "rel-out-a1", role: "engineer", stage: "VERIFY", tier: "HUMAN", status: "submitted", attempt: 1 }),
    env(13, "verified_pass", { task_id: "task-rel-out", plan_id: "plan-pass", run_id: "rel-out-a1", role: "reviewer", stage: "VERIFY", tier: "HUMAN", status: "verified_pass", attempt: 1 }),

    env(14, "task_queued", { task_id: "task-block", plan_id: "plan-pass", role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "queued", attempt: 3 }),
    env(15, "claimed", { task_id: "task-block", plan_id: "plan-pass", run_id: "run-block-a3", role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "claimed", attempt: 3 }),
    env(16, "submitted", { task_id: "task-block", plan_id: "plan-pass", run_id: "run-block-a3", role: "engineer", stage: "VERIFY", tier: "FOUNDER", status: "submitted", attempt: 3 }),
    env(17, "verified_fail", { task_id: "task-block", plan_id: "plan-pass", run_id: "run-block-a3", role: "reviewer", stage: "VERIFY", tier: "FOUNDER", status: "verified_fail", attempt: 3 }),
    env(18, "blocked_founder", { task_id: "task-block", plan_id: "plan-pass", run_id: "run-block-a3", role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "blocked_founder", attempt: 3, error_code: "FALLBACK_REASON" }),

    env(19, "role_prompt_approved", { role: "engineer", prompt_sha256: sha256(oldRoleBody), prompt_body: oldRoleBody, references: [] }),
    env(20, "workflow_approved", { workflow_id: "release-flow", workflow_sha256: sha256(oldWorkflowBody), workflow_body: oldWorkflowBody }),
  ];

  writeFileSync(fpath(ctx, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);

  mkdirSync(fpath(ctx, "runs", "run-block-a3"), { recursive: true });
  writeFileSync(fpath(ctx, "runs", "run-block-a3", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: opts.blockedReason, code: 1 }], l2: [] }));
  mkdirSync(fpath(ctx, "artifacts", "rel-pr-a1"), { recursive: true });
  writeFileSync(fpath(ctx, "artifacts", "rel-pr-a1", "pr.json"), JSON.stringify({ number: 42, branch: "efk/x", head_sha: "0123456789abcdef0123456789abcdef01234567" }));

  writeFileSync(
    fpath(ctx, "daemon.json"),
    JSON.stringify({
      pid: 999,
      started_at: "2026-01-03T00:00:00.000Z",
      last_tick_at: "2026-01-03T11:00:00.000Z",
      ticks: 10,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
      roles: { engineer: { failures: 5, next_at: null, paused: "REPEATED_FAILURES" } },
      paused: "BUDGET_EXCEEDED",
    }),
  );

  return ctx;
}

function runNotificationsCli(ctxRoot: string, ...args: string[]) {
  const cliPath = join(import.meta.dir, "..", "src", "cli.ts");
  const res = Bun.spawnSync({
    cmd: ["bun", cliPath, ...args],
    cwd: ctxRoot,
    env: { ...process.env, EFK_HARNESS_ADAPTER: "none" },
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: res.exitCode,
    out: Buffer.from(res.stdout).toString("utf8"),
    err: Buffer.from(res.stderr).toString("utf8"),
  };
}

describe("notifications feed", () => {
  test("AC-1 copy table strings", async () => {
    const ctx = await setupFixture({ blockedReason: "pr-gates", withBudgetLimits: true });
    const feed = notifications(ctx).items;
    const byKey = new Map(feed.map((x) => [`${x.kind}:${x.id}`, x]));

    expect(byKey.get("plan:plan-pass")).toMatchObject({
      title: "Plan ready for approval",
      body: "plan-pass passed review. Open it to read the plan and approve.",
    });
    expect(byKey.get("plan:plan-cap")).toMatchObject({
      title: "Plan needs your decision",
      body: "plan-cap failed review 2 times. Open it to see the findings.",
    });
    expect(byKey.get("release:rel-pr-a1")).toMatchObject({
      title: "Ready to release",
      body: "task-rel-pr passed all checks. PR #42 is ready to merge.",
    });
    expect(byKey.get("release:rel-out-a1")).toMatchObject({
      title: "Ready to release",
      body: "task-rel-out passed all checks. Its output is ready to release.",
    });
    expect(byKey.get("blocked:task-block")).toMatchObject({
      title: "Task stopped",
      body: "task-block stopped after 3 attempts: pr-gates.",
    });
    expect(byKey.get("paused:budget")).toMatchObject({
      title: "Factory paused: budget reached",
      body: "Builds are paused until you resume. Spend so far: $6.00 of $5.00 (daily).",
    });
    expect(byKey.get("paused:engineer")).toMatchObject({
      title: "engineer paused",
      body: "It failed 5 times in a row. Builds for this role are paused.",
    });
    expect(byKey.get("role:engineer")).toMatchObject({
      title: "Role prompt changed",
      body: "The engineer prompt changed and needs your approval.",
    });
    expect(byKey.get("workflow:release-flow")).toMatchObject({
      title: "Workflow changed",
      body: "release-flow changed and needs your approval.",
    });

    const ctxNoBudget = await setupFixture({ blockedReason: "pr-gates", withBudgetLimits: false });
    const noBudget = notifications(ctxNoBudget).items.find((x) => x.kind === "paused" && x.id === "budget");
    expect(noBudget).toMatchObject({
      title: "Factory paused: budget reached",
      body: "Builds are paused until you resume.",
    });
  });

  test("AC-2 safety + length + scrub + truncation", async () => {
    const longReason = `broken-check ghp_ABCDEF123456ABCDEF123456 and then ${"x".repeat(220)}`;
    const ctx = await setupFixture({ blockedReason: longReason, withBudgetLimits: true });
    const feed = notifications(ctx).items;
    const pendingItems = pending(ctx).items;
    const pendingByKindId = new Map(pendingItems.map((x) => [`${x.kind}:${x.id}`, x]));

    for (const item of feed) {
      expect(item.title.length).toBeLessThanOrEqual(40);
      expect(item.body.length).toBeLessThanOrEqual(140);
      expect(item.body).not.toContain("--confirm");
      expect(item.body).not.toContain("efk ");
      const pendingRow = pendingByKindId.get(`${item.kind}:${item.id}`);
      expect(pendingRow).toBeDefined();
      if (pendingRow) expect(item.body).not.toContain(pendingRow.confirm);
    }

    const blocked = feed.find((x) => x.kind === "blocked" && x.id === "task-block");
    expect(blocked).toBeDefined();
    expect(blocked!.body).not.toContain("ghp_ABCDEF123456ABCDEF123456");
    expect(blocked!.body.endsWith("….") || blocked!.body.endsWith("…")).toBe(true);
    expect(blocked!.body.length).toBeLessThanOrEqual(140);
  });

  test("AC-3 cli --json shape, key derivation, pending parity, ordering, empty output", async () => {
    const ctx = await setupFixture({ blockedReason: "pr-gates", withBudgetLimits: true });
    const cliJson = runNotificationsCli(ctx.root, "notifications", "--json");
    expect(cliJson.exitCode).toBe(0);
    const parsed = JSON.parse(cliJson.out) as { items: Array<{ key: string; kind: string; id: string; title: string; body: string; since: string; link: string }> };

    for (const item of parsed.items) {
      expect(item.link).toBe(`#open=${item.kind}:${encodeURIComponent(item.id)}`);
      const pendingRow = pending(ctx).items.find((p) => p.kind === item.kind && p.id === item.id);
      expect(pendingRow).toBeDefined();
      if (pendingRow) expect(item.key).toBe(sha256(`${item.kind}:${item.id}:${pendingRow.confirm}`).slice(0, 16));
    }

    const roleBefore = parsed.items.find((x) => x.kind === "role" && x.id === "engineer")?.key;
    writeFileSync(fpath(ctx, "roles", "engineer.md"), "another prompt update\n");
    const after = JSON.parse(runNotificationsCli(ctx.root, "notifications", "--json").out) as { items: Array<{ key: string; kind: string; id: string }> };
    const roleAfter = after.items.find((x) => x.kind === "role" && x.id === "engineer")?.key;
    expect(roleBefore).toBeDefined();
    expect(roleAfter).toBeDefined();
    expect(roleAfter).not.toBe(roleBefore);

    const pendingSet = new Set(pending(ctx).items.map((x) => `${x.kind}:${x.id}`));
    const notifSet = new Set(after.items.map((x) => `${x.kind}:${x.id}`));
    expect(notifSet).toEqual(pendingSet);

    for (let i = 1; i < parsed.items.length; i += 1) {
      const prev = parsed.items[i - 1]!;
      const cur = parsed.items[i]!;
      const prevTs = Date.parse(prev.since);
      const curTs = Date.parse(cur.since);
      expect(prevTs <= curTs || (prevTs === curTs && prev.key <= cur.key)).toBe(true);
    }

    const emptyCtx = mkCtx();
    const init = await cli(emptyCtx, "init", "--from", draft(emptyCtx));
    expect(init.code).toBe(0);
    const emptyJson = runNotificationsCli(emptyCtx.root, "notifications", "--json");
    expect(emptyJson.exitCode).toBe(0);
    expect(emptyJson.out.trim()).toBe('{"items":[]}');

    const emptyText = runNotificationsCli(emptyCtx.root, "notifications");
    expect(emptyText.exitCode).toBe(0);
    expect(emptyText.out).toContain("Nothing needs you.");

    const formatted = formatNotifications({ items: [] });
    expect(formatted).toBe("Nothing needs you.\n");
  });
});
