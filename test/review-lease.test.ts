import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { cli, draft, env, mkCtx, writePlan } from "./helpers";

describe("reviewer lease", () => {
  test("next --role reviewer emits review_claimed and skips live leases", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const ctx = mkCtx({ now: () => new Date(nowMs) });

    await cli(ctx, "init", "--from", draft(ctx, (d) => {
      d.budgets = { claim_ttl_sec: 3600, wall_sec: 30 };
    }));
    await cli(ctx, "plan", "add", writePlan(ctx));
    await cli(ctx, "approve", "p1");

    const picked = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
    const run = picked.run_id;
    const artifactDir = join(ctx.root, ".factory", "artifacts", run);
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, "test-report.json"), JSON.stringify({ passed: 3, failed: 0 }));
    writeFileSync(join(artifactDir, "patch.diff"), "+++ b/src/a.ts\n");
    writeFileSync(
      join(ctx.root, ".factory", "runs", run, "result.json"),
      JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`] }),
    );
    await cli(ctx, "submit", run);

    const first = JSON.parse((await cli(ctx, "next", "--role", "reviewer", "--json")).out) as { task: string | null };
    expect(first.task).toBe("p1.build");
    const claims1 = readEvents(ctx).filter((e) => e.event === "review_claimed");
    expect(claims1).toHaveLength(1);
    expect(claims1[0]?.lease_expires_at).toBe("2026-01-01T00:00:30.000Z");

    const blocked = JSON.parse((await cli(ctx, "next", "--role", "reviewer", "--json")).out) as { task: string | null };
    expect(blocked.task).toBeNull();

    const board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { review_lease_expires_at: string | null }> };
    expect(board.tasks["p1.build"]?.review_lease_expires_at).toBe("2026-01-01T00:00:30.000Z");

    nowMs += 31_000;
    const second = JSON.parse((await cli(ctx, "next", "--role", "reviewer", "--json")).out) as { task: string | null };
    expect(second.task).toBe("p1.build");
    const claims2 = readEvents(ctx).filter((e) => e.event === "review_claimed");
    expect(claims2).toHaveLength(2);
    expect(claims2[1]?.lease_expires_at).toBe("2026-01-01T00:01:01.000Z");
  });

  test("replay clears review lease on terminal review events", () => {
    const clearers = [
      { event: "verified_pass", status: "verified_pass" },
      { event: "verified_fail", status: "verified_fail" },
      { event: "review_failed", status: "submitted" },
      { event: "requeued", status: "queued" },
      { event: "blocked", status: "blocked" },
      { event: "blocked_human", status: "blocked_human" },
      { event: "blocked_founder", status: "blocked_founder" },
      { event: "reverify", status: "submitted" },
    ] as const;

    for (const c of clearers) {
      const rows = [
        env(1, "task_queued", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", status: "queued", attempt: 1, run_id: "p1.build-a1" }),
        env(2, "submitted", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", status: "submitted", attempt: 1, run_id: "p1.build-a1" }),
        env(3, "review_claimed", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "reviewer", status: "submitted", attempt: 1, run_id: "p1.build-a1", lease_expires_at: "2026-01-01T00:00:30.000Z" }),
        env(4, c.event, { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "reviewer", status: c.status, attempt: 1, run_id: "p1.build-a1" }),
      ];
      const t = replay(rows).tasks["p1.build"];
      expect(t?.review_lease_expires_at).toBeNull();
    }

    const leasedOnly = replay([
      env(1, "task_queued", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", status: "queued", attempt: 1, run_id: "p1.build-a1" }),
      env(2, "submitted", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "engineer", status: "submitted", attempt: 1, run_id: "p1.build-a1" }),
      env(3, "review_claimed", { plan_id: "p1", task_id: "p1.build", lineage_id: "p1.build", role: "reviewer", status: "submitted", attempt: 1, run_id: "p1.build-a1", lease_expires_at: "2026-01-01T00:00:30.000Z" }),
    ]).tasks["p1.build"];
    expect(leasedOnly?.review_lease_expires_at).toBe("2026-01-01T00:00:30.000Z");
  });
});
