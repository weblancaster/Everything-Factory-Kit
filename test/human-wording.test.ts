import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES } from "../src/errors";
import { proposal } from "../src/improve";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import { cli, draft, mkCtx, writePlan } from "./helpers";

const ROOT = join(import.meta.dir, "..");

const USER_FACING_PATHS = [
  "README.md",
  "START-HERE.md",
  "SKILL.md",
  "CONTRIBUTING.md",
  "FACTORY.md",
  "AGENTS.md",
  "docs",
  "examples",
  "seeds",
  "adapters",
  "scripts",
  "templates",
  ".factory/config",
];

const scanFiles = (p: string): string[] => {
  const abs = join(ROOT, p);
  if (!existsSync(abs)) return [];
  const entries: string[] = [];
  const walk = (rel: string) => {
    const full = join(ROOT, rel);
    const st = statSync(full);
    if (st.isDirectory()) {
      for (const e of readdirSync(full, { withFileTypes: true })) walk(join(rel, e.name));
      return;
    }
    if (full.endsWith(".png") || full.endsWith(".jpg") || full.endsWith(".ico") || full.endsWith(".gif") || full.endsWith(".webp")) return;
    entries.push(rel);
  };
  walk(p);
  return entries;
};

describe("human wording", () => {
  test("AC-1: no founder wording in user-facing files", () => {
    for (const p of USER_FACING_PATHS.flatMap(scanFiles)) {
      const text = readFileSync(join(ROOT, p), "utf8");
      expect(text.toLowerCase()).not.toContain("founder");
    }
  });

  test("AC-2: examples and seeds use HUMAN tier", async () => {
    const files = [
      ...readdirSync(join(ROOT, "examples")).map((d) => join(ROOT, "examples", d, "factory.yaml")),
      ...readdirSync(join(ROOT, "seeds")).filter((f) => f.endsWith(".yaml")).map((f) => join(ROOT, "seeds", f)),
      join(ROOT, ".factory/config/factory.yaml"),
    ];

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const tiers = [...text.matchAll(/min_tier:\s*([A-Z_]+)/g)].map((m) => m[1]).filter((t): t is string => typeof t === "string");
      for (const tier of tiers) expect(["AUTO", "REVIEWED", "HUMAN"]).toContain(tier);
      const validated = await cli(mkCtx(), "validate", file);
      expect(validated.code).toBe(0);
    }
  });

  test("AC-3: improve generates HUMAN tier", () => {
    const p = proposal("2026-11-08T20:15:00.000Z", "engineer", [{ key: "x", count: 2, runs: ["a", "b"], last_ts: "2026-01-01T00:00:00.000Z", stale: false }], []);
    expect(p?.yaml).toContain("tier: HUMAN");
  });

  test("AC-4: FOUNDER plan is normalised to HUMAN", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);
    const plan = writePlan(ctx, "p.yaml", (s) => s.replace("tier: AUTO", "tier: FOUNDER"));
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const boardAfterApprove = replay(readEvents(ctx));
    expect(boardAfterApprove.tasks["p1.build"]?.tier).toBe("HUMAN");

    for (let n = 0; n < 2; n += 1) {
      const next = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
      const run = next.run_id;
      const art = join(ctx.root, ".factory/artifacts", run);
      mkdirSync(art, { recursive: true });
      writeFileSync(join(art, "test-report.json"), JSON.stringify({ passed: 0, failed: 1 }));
      writeFileSync(join(art, "patch.diff"), "+++ b/src/a.ts\n");
      writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
      const result: any = {
        summary: "fail",
        artifacts: [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`, `.factory/artifacts/${run}/pr.json`],
      };
      if (n === 1) result.responses = [
        { id: "L1:tests-pass", action: "FIX", note: "fix" },
        { id: "L2:R1", action: "FIX", note: "fix" },
      ];
      writeFileSync(join(ctx.root, ".factory/runs", run, "result.json"), JSON.stringify(result));
      expect((await cli(ctx, "submit", run)).code).toBe(0);
      const verdict = join(ctx.root, `v-${n}.json`);
      writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 0, citation: "t:1" }] }));
      expect((await cli(ctx, "verify", run, "--verdict", verdict)).code).toBe(0);
    }

    const events = readEvents(ctx);
    expect(replay(events).tasks["p1.build"]?.status).toBe("blocked_human");
    expect(events.some((e) => e.event === "blocked_founder")).toBe(false);
  });

  test("AC-6: error texts say human", () => {
    expect(ERROR_CODES.HUMAN_REQUIRED).toBe("Human approval is required before this run can continue.");
    expect(ERROR_CODES.REVIEW_FAILED_TWICE).toContain("A human must run");
    expect(ERROR_CODES.REVIEW_FAILED_TWICE.toLowerCase()).not.toContain("founder");
    expect(ERROR_CODES.FOUNDER_REQUIRED).toBe("Founder approval is required before this run can continue.");
  });
});
