import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { fpath } from "../src/ctx";
import { env, mkCtx, cli, draft } from "./helpers";

const cfgWithBudget = {
  name: "n-test",
  roles: [
    { id: "tech-lead", stage: "PLAN" },
    { id: "engineer", stage: "PRODUCE", adapter: "pi-build", env_allow: ["PATH"] },
    { id: "reviewer", stage: "VERIFY", adapter: "pi-review", env_allow: ["PATH"] },
    { id: "releaser", stage: "RELEASE" },
  ],
  adapters: {
    "pi-build": { mode: "run", model: "m1", worker_cmd: "echo" },
    "pi-review": { mode: "run", model: "m2", worker_cmd: "echo" },
  },
  checks: [{ id: "pr-gates", kind: "script", command: "echo ok", timeout_sec: 10 }],
  budgets: { claim_ttl_sec: 1000, daily_usd: 10, weekly_usd: 50 },
  plan_review: { required: true, adapter: "pi-review", max_rounds: 2 },
  tiers: { rules: [{ match: { role: "engineer" }, min_tier: "HUMAN" }] },
  release: {},
};

async function setupFixture(withBudget = true) {
  const ctx = mkCtx({ now: () => new Date("2026-01-10T12:00:00.000Z") });
  await cli(ctx, "init", "--from", draft(ctx));
  const cfg = withBudget ? cfgWithBudget : { ...cfgWithBudget, budgets: { claim_ttl_sec: 1000 } };
  writeFileSync(fpath(ctx, "efk.yaml"), JSON.stringify(cfg, null, 2));

  mkdirSync(fpath(ctx, "roles"), { recursive: true });
  mkdirSync(fpath(ctx, "workflows"), { recursive: true });
  mkdirSync(fpath(ctx, "runs", "run-release-pr"), { recursive: true });
  mkdirSync(fpath(ctx, "runs", "run-release-out"), { recursive: true });
  mkdirSync(fpath(ctx, "runs", "run-blocked"), { recursive: true });
  mkdirSync(fpath(ctx, "artifacts", "run-release-pr"), { recursive: true });

  writeFileSync(fpath(ctx, "roles", "engineer.md"), "new prompt");
  writeFileSync(fpath(ctx, "workflows", "deploy.md"), "Role: engineer\nSteps: do it\n");
  const fixed = new Date("2026-01-09T09:00:00.000Z");
  utimesSync(fpath(ctx, "roles", "engineer.md"), fixed, fixed);
  utimesSync(fpath(ctx, "workflows", "deploy.md"), new Date("2026-01-09T09:10:00.000Z"), new Date("2026-01-09T09:10:00.000Z"));

  writeFileSync(fpath(ctx, "artifacts", "run-release-pr", "pr.json"), JSON.stringify({ number: 42, head_sha: "a".repeat(40), branch: "efk/x" }));
  writeFileSync(fpath(ctx, "runs", "run-release-pr", "verdict.json"), JSON.stringify({ pass: true, l1: [], l2: [] }));
  writeFileSync(fpath(ctx, "runs", "run-release-out", "verdict.json"), JSON.stringify({ pass: true, l1: [], l2: [] }));
  writeFileSync(fpath(ctx, "runs", "run-blocked", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [] }));

  writeFileSync(fpath(ctx, "daemon.json"), JSON.stringify({
    pid: 1,
    started_at: "2026-01-10T10:00:00.000Z",
    last_tick_at: "2026-01-10T12:00:00.000Z",
    ticks: 1,
    last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    roles: { engineer: { failures: 6, next_at: null, paused: "REPEATED_FAILURES" } },
    paused: "BUDGET_EXCEEDED",
  }, null, 2));

  const lines = [
    env(1, "plan_added", { ts: "2026-01-01T00:00:00.000Z", plan_id: "plan-pass", tier: "HUMAN", plan_sha256: "sha-pass", plan_body: "tier: HUMAN\ntasks: []\n" }),
    env(2, "plan_reviewed", { ts: "2026-01-01T00:01:00.000Z", plan_id: "plan-pass", reviewed_sha256: "sha-pass", review_verdict: "pass", note_count: 0 }),
    env(3, "plan_added", { ts: "2026-01-01T00:02:00.000Z", plan_id: "plan-cap", tier: "HUMAN", plan_sha256: "sha-cap", plan_body: "tier: HUMAN\ntasks: []\n" }),
    env(4, "plan_reviewed", { ts: "2026-01-01T00:03:00.000Z", plan_id: "plan-cap", reviewed_sha256: "sha-cap", review_verdict: "fail", note_count: 1 }),
    env(5, "plan_reviewed", { ts: "2026-01-01T00:04:00.000Z", plan_id: "plan-cap", reviewed_sha256: "sha-cap", review_verdict: "fail", note_count: 1 }),

    env(6, "task_queued", { ts: "2026-01-01T00:05:00.000Z", plan_id: "plan-pass", task_id: "t-release-pr", run_id: null, status: "queued", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1 }),
    env(7, "claimed", { ts: "2026-01-01T00:06:00.000Z", plan_id: "plan-pass", task_id: "t-release-pr", run_id: "run-release-pr", status: "claimed", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1 }),
    env(8, "submitted", { ts: "2026-01-01T00:07:00.000Z", plan_id: "plan-pass", task_id: "t-release-pr", run_id: "run-release-pr", status: "submitted", role: "engineer", stage: "VERIFY", tier: "HUMAN", attempt: 1 }),
    env(9, "verified_pass", { ts: "2026-01-01T00:08:00.000Z", plan_id: "plan-pass", task_id: "t-release-pr", run_id: "run-release-pr", status: "verified_pass", role: "reviewer", stage: "VERIFY", tier: "HUMAN", attempt: 1 }),

    env(10, "task_queued", { ts: "2026-01-01T00:09:00.000Z", plan_id: "plan-pass", task_id: "t-release-out", run_id: null, status: "queued", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1 }),
    env(11, "claimed", { ts: "2026-01-01T00:10:00.000Z", plan_id: "plan-pass", task_id: "t-release-out", run_id: "run-release-out", status: "claimed", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1 }),
    env(12, "submitted", { ts: "2026-01-01T00:11:00.000Z", plan_id: "plan-pass", task_id: "t-release-out", run_id: "run-release-out", status: "submitted", role: "engineer", stage: "VERIFY", tier: "HUMAN", attempt: 1 }),
    env(13, "verified_pass", { ts: "2026-01-01T00:12:00.000Z", plan_id: "plan-pass", task_id: "t-release-out", run_id: "run-release-out", status: "verified_pass", role: "reviewer", stage: "VERIFY", tier: "HUMAN", attempt: 1 }),

    env(14, "task_queued", { ts: "2026-01-01T00:13:00.000Z", plan_id: "plan-pass", task_id: "t-blocked", run_id: null, status: "queued", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1 }),
    env(15, "claimed", { ts: "2026-01-01T00:14:00.000Z", plan_id: "plan-pass", task_id: "t-blocked", run_id: "run-blocked", status: "claimed", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 3 }),
    env(16, "blocked", { ts: "2026-01-01T00:15:00.000Z", plan_id: "plan-pass", task_id: "t-blocked", run_id: "run-blocked", status: "blocked", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 3, error_code: "FAIL" }),

    env(17, "role_prompt_approved", { ts: "2026-01-01T00:16:00.000Z", role: "engineer", prompt_sha256: "old-role-sha", prompt_body: "old prompt", references: [] }),
    env(18, "workflow_approved", { ts: "2026-01-01T00:17:00.000Z", workflow_id: "deploy", workflow_sha256: "old-wf-sha", workflow_body: "old wf" }),

    env(19, "claimed", { ts: "2026-01-10T11:00:00.000Z", task_id: "spend", plan_id: "plan-pass", run_id: "spend-1", status: "claimed", role: "engineer", stage: "PRODUCE", tier: "HUMAN", attempt: 1, cost_usd: 12.34 }),
  ];
  writeFileSync(fpath(ctx, "events.jsonl"), `${lines.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return ctx;
}

function byKindId(items: Array<{ kind: string; id: string; title: string; body: string }>, kind: string, id: string) {
  const hit = items.find((i) => i.kind === kind && i.id === id);
  expect(hit).toBeDefined();
  return hit!;
}

describe("notifications", () => {
  test("AC-1 copy table strings", async () => {
    const ctx = await setupFixture(true);
    const out = await cli(ctx, "notifications", "--json");
    const items = (JSON.parse(out.out) as { items: Array<{ kind: string; id: string; title: string; body: string }> }).items;

    expect(byKindId(items, "plan", "plan-pass")).toMatchObject({
      kind: "plan",
      id: "plan-pass",
      title: "Plan ready for approval",
      body: "plan-pass passed review. Open it to read the plan and approve.",
    });
    expect(byKindId(items, "plan", "plan-cap")).toMatchObject({
      kind: "plan",
      id: "plan-cap",
      title: "Plan needs your decision",
      body: "plan-cap failed review 2 times. Open it to see the findings.",
    });
    expect(byKindId(items, "release", "run-release-pr")).toMatchObject({
      kind: "release",
      id: "run-release-pr",
      title: "Ready to release",
      body: "t-release-pr passed all checks. PR #42 is ready to merge.",
    });
    expect(byKindId(items, "release", "run-release-out")).toMatchObject({
      kind: "release",
      id: "run-release-out",
      title: "Ready to release",
      body: "t-release-out passed all checks. Its output is ready to release.",
    });
    expect(byKindId(items, "blocked", "t-blocked")).toMatchObject({
      kind: "blocked",
      id: "t-blocked",
      title: "Task stopped",
      body: "t-blocked stopped after 3 attempts: pr-gates.",
    });
    expect(byKindId(items, "paused", "budget")).toMatchObject({
      kind: "paused",
      id: "budget",
      title: "Factory paused: budget reached",
      body: "Builds are paused until you resume. Spend so far: $12.34 of $10.00 (daily).",
    });
    expect(byKindId(items, "paused", "engineer")).toMatchObject({
      kind: "paused",
      id: "engineer",
      title: "engineer paused",
      body: "It failed 6 times in a row. Builds for this role are paused.",
    });
    expect(byKindId(items, "role", "engineer")).toMatchObject({
      kind: "role",
      id: "engineer",
      title: "Role prompt changed",
      body: "The engineer prompt changed and needs your approval.",
    });
    expect(byKindId(items, "workflow", "deploy")).toMatchObject({
      kind: "workflow",
      id: "deploy",
      title: "Workflow changed",
      body: "deploy changed and needs your approval.",
    });

    const noBudgetCtx = await setupFixture(false);
    const noBudgetOut = await cli(noBudgetCtx, "notifications", "--json");
    const noBudgetItems = (JSON.parse(noBudgetOut.out) as { items: Array<{ kind: string; id: string; title: string; body: string }> }).items;
    expect(byKindId(noBudgetItems, "paused", "budget")).toMatchObject({
      kind: "paused",
      id: "budget",
      title: "Factory paused: budget reached",
      body: "Builds are paused until you resume.",
    });
  });

  test("AC-2 title/body limits, scrub, and truncation", async () => {
    const ctx = await setupFixture(true);
    const longReason = `ghp_${"A".repeat(24)}-${"x".repeat(250)}`;
    writeFileSync(fpath(ctx, "runs", "run-blocked", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: longReason, code: 1 }], l2: [] }));

    const out = await cli(ctx, "notifications", "--json");
    const items = (JSON.parse(out.out) as { items: Array<{ title: string; body: string; kind: string; id: string }> }).items;
    for (const item of items) {
      expect(item.title.length).toBeLessThanOrEqual(40);
      expect(item.body.length).toBeLessThanOrEqual(140);
      expect(item.body).not.toContain("--confirm");
      expect(item.body.toLowerCase()).not.toContain("efk ");
    }
    const blocked = items.find((i) => i.kind === "blocked" && i.id === "t-blocked")!;
    expect(blocked.body).not.toContain(`ghp_${"A".repeat(24)}`);
    expect(blocked.body.endsWith("….") || blocked.body.endsWith("…")).toBe(true);
  });

  test("AC-3 json contract, key hash, pending parity, sorting, and empty output", async () => {
    const ctx = await setupFixture(true);
    const cliPath = resolve(process.cwd(), "src/cli.ts");
    const proc = Bun.spawnSync(["bun", cliPath, "notifications", "--json"], { cwd: ctx.root, stdout: "pipe", stderr: "pipe", env: process.env });
    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(Buffer.from(proc.stdout).toString("utf8")) as { items: Array<{ key: string; kind: string; id: string; since: string; link: string }> };

    const pendingOut = await cli(ctx, "pending", "--json");
    const pendingItems = (JSON.parse(pendingOut.out) as { items: Array<{ kind: string; id: string; confirm: string }> }).items;

    const pairSet = new Set(parsed.items.map((i) => `${i.kind}:${i.id}`));
    expect(pairSet).toEqual(new Set(pendingItems.map((i) => `${i.kind}:${i.id}`)));

    for (const item of parsed.items) {
      const p = pendingItems.find((x) => x.kind === item.kind && x.id === item.id)!;
      const expected = createHash("sha256").update(`${item.kind}:${item.id}:${p.confirm}`).digest("hex").slice(0, 16);
      expect(item.key).toBe(expected);
      expect(item.link).toBe(`#open=${item.kind}:${encodeURIComponent(item.id)}`);
    }

    const sorted = [...parsed.items].sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || a.key.localeCompare(b.key));
    expect(parsed.items).toEqual(sorted);

    const roleFile = fpath(ctx, "roles", "engineer.md");
    writeFileSync(roleFile, `${readFileSync(roleFile, "utf8")}\nchanged`);
    const next = await cli(ctx, "notifications", "--json");
    const nextItems = (JSON.parse(next.out) as { items: Array<{ kind: string; id: string; key: string }> }).items;
    const oldRole = parsed.items.find((i) => i.kind === "role" && i.id === "engineer")!;
    const newRole = nextItems.find((i) => i.kind === "role" && i.id === "engineer")!;
    expect(newRole.key).not.toBe(oldRole.key);

    const empty = mkCtx();
    await cli(empty, "init", "--from", draft(empty));
    writeFileSync(fpath(empty, "events.jsonl"), "");
    const emptyJson = await cli(empty, "notifications", "--json");
    expect(emptyJson.code).toBe(0);
    expect(JSON.parse(emptyJson.out)).toEqual({ items: [] });
    const emptyText = await cli(empty, "notifications");
    expect(emptyText.out).toBe("Nothing needs you.\n");
  });
});
