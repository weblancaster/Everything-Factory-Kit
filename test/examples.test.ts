import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, env, mkCtx } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";
import type { Ctx } from "../src/ctx";

const EX = join(import.meta.dir, "../examples");
const ROOT = join(import.meta.dir, "..");
const DIRS = readdirSync(EX).sort();
const L1: Record<string, string> = {
  software: "tests-pass", "content-marketing": "post-rules", "customer-support": "reply-rules",
  "sales-outreach": "email-rules", "research-report": "claims-grounded", "data-analytics": "metrics-valid",
};
const yaml = (p: string) => Bun.YAML.parse(readFileSync(p, "utf8")) as Record<string, any>;
const fixtureFiles = (dir: string, kind: "pass" | "fail") => readdirSync(join(EX, dir, "fixtures", kind));

/** init -> plan add -> approve -> next; returns the run and its artifacts dir. */
async function start(dir: string) {
  const ctx = mkCtx();
  const f = join(EX, dir, "factory.yaml");
  expect((await cli(ctx, "validate", f)).code).toBe(0);
  expect((await cli(ctx, "init", "--from", f)).code).toBe(0);
  const scorerDir = join(EX, dir, "scorers");
  if (existsSync(scorerDir)) {
    mkdirSync(join(ctx.root, "factory"), { recursive: true });
    cpSync(scorerDir, join(ctx.root, "factory", "scorers"), { recursive: true });
  }
  const plan = join(EX, dir, "plan.yaml");
  expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  const role = yaml(plan).tasks[0].role as string;
  const n = JSON.parse((await cli(ctx, "next", "--role", role, "--json")).out) as { run_id: string };
  return { ctx, run: n.run_id };
}

/** Copies fixtures + extra files into the artifacts dir, submits, verifies with an all-1 L2 verdict. */
async function submitAndVerify(ctx: Ctx, run: string, dir: string, kind: "pass" | "fail", extra: Record<string, string> = {}) {
  const art = join(ctx.root, ".factory/artifacts", run);
  mkdirSync(art, { recursive: true });
  cpSync(join(EX, dir, "fixtures", kind), art, { recursive: true });
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(art, name), body);
  const rel = [...fixtureFiles(dir, kind), ...Object.keys(extra)].map((f) => `.factory/artifacts/${run}/${f}`);
  writeFileSync(join(ctx.root, ".factory/runs", run, "result.json"), JSON.stringify({ summary: "done", artifacts: rel }));
  expect((await cli(ctx, "submit", run)).code).toBe(0);
  const factory = yaml(join(EX, dir, "factory.yaml"));
  const citation = factory.verify?.citations === "artifact" ? `${rel[0]}:1` : "README.md:1";
  const vf = join(ctx.root, "verdict.json");
  writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation }] }));
  const out = JSON.parse((await cli(ctx, "verify", run, "--verdict", vf)).out) as { pass: boolean };
  return out.pass;
}
const taskStatus = (ctx: Ctx) => replay(readEvents(ctx)).tasks["p1.build"]?.status;
const submittedTier = (ctx: Ctx) => readEvents(ctx).find((e) => e.event === "submitted")?.tier;

describe("examples", () => {
  test("AC-1 exactly six examples", () => {
    expect(DIRS).toEqual(["content-marketing", "customer-support", "data-analytics", "research-report", "sales-outreach", "software"]);
  });

  for (const dir of DIRS) {
    test(`${dir}: validates (AC-2)`, async () => {
      expect((await cli(mkCtx(), "validate", join(EX, dir, "factory.yaml"))).code).toBe(0);
    });

    test(`${dir}: pass fixture -> released (AC-3)`, async () => {
      const { ctx, run } = await start(dir);
      expect(await submitAndVerify(ctx, run, dir, "pass")).toBe(true);
      expect((await cli(ctx, "release", run)).code).toBe(0);
      expect(taskStatus(ctx)).toBe("released");
    });

    test(`${dir}: fail fixture fails only its L1 check (AC-4)`, async () => {
      const { ctx, run } = await start(dir);
      expect(await submitAndVerify(ctx, run, dir, "fail")).toBe(false);
      expect(taskStatus(ctx)).toBe("queued");
      expect(readEvents(ctx).filter((e) => e.event === "verified_fail")).toHaveLength(1);
      const v = JSON.parse(readFileSync(join(ctx.root, ".factory/runs", run, "verdict.json"), "utf8")) as { l1: { id: string; code: number }[]; l2: { score: number }[] };
      expect(v.l1.filter((c) => c.code !== 0).map((c) => c.id)).toEqual([L1[dir]!]);
      expect(v.l2.every((c) => c.score === 1)).toBe(true);
    });
  }

  test("AC-5 software migration.sql -> FOUNDER; plain patch stays AUTO", async () => {
    const a = await start("software");
    await submitAndVerify(a.ctx, a.run, "software", "pass", { "migration.sql": "ALTER TABLE t ADD COLUMN c int;\n" });
    expect(submittedTier(a.ctx)).toBe("FOUNDER");
    const b = await start("software");
    await submitAndVerify(b.ctx, b.run, "software", "pass");
    expect(submittedTier(b.ctx)).toBe("AUTO");
  });
  test("AC-5 customer-support refund-agent task -> FOUNDER", async () => {
    const { ctx, run } = await start("customer-support");
    await submitAndVerify(ctx, run, "customer-support", "pass");
    expect(submittedTier(ctx)).toBe("FOUNDER");
  });
  test("AC-5 content-marketing writer -> REVIEWED", async () => {
    const { ctx, run } = await start("content-marketing");
    await submitAndVerify(ctx, run, "content-marketing", "pass");
    expect(submittedTier(ctx)).toBe("REVIEWED");
  });
  test("AC-5 sales-outreach copywriter -> REVIEWED", async () => {
    const { ctx, run } = await start("sales-outreach");
    await submitAndVerify(ctx, run, "sales-outreach", "pass");
    expect(submittedTier(ctx)).toBe("REVIEWED");
  });

  test("AC-6 every example uses efk exec checks and draft-only release", () => {
    for (const dir of DIRS) {
      const y = yaml(join(EX, dir, "factory.yaml"));
      const cmd = String(y.checks?.[0]?.command ?? "");
      expect(cmd.startsWith("efk exec ")).toBe(true);
      expect(y.release?.command).toBeUndefined();
    }
  });

  test("AC-17 non-software examples opt in to artifact citation resolution", () => {
    for (const dir of ["content-marketing", "customer-support", "sales-outreach", "research-report", "data-analytics"]) {
      const y = yaml(join(EX, dir, "factory.yaml"));
      expect(y.verify?.citations).toBe("artifact");
    }
    const software = yaml(join(EX, "software", "factory.yaml"));
    expect(software.verify).toBeUndefined();
  });

  test("AC-6: software example keeps software plan-review checks", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", join(EX, "software", "factory.yaml"))).code).toBe(0);
    const cfg = Bun.YAML.parse(readFileSync(join(ctx.root, ".factory", "efk.yaml"), "utf8")) as any;
    expect(cfg.plan_review.lenses[1].standard).toBe("plan-review/software.yaml");
    const lensPath = join(ctx.root, ".factory", "plan-review", "software.yaml");
    expect(existsSync(lensPath)).toBe(true);
    const lensText = readFileSync(lensPath, "utf8");
    expect(lensText).toContain("file:line");
    expect(lensText).toContain("PR base");
  });

  test("AC-11 content-marketing scorer example flags 1/2 runs", async () => {
    const { ctx } = await start("content-marketing");

    mkdirSync(join(ctx.root, ".factory/runs/p1.build-a1"), { recursive: true });
    mkdirSync(join(ctx.root, ".factory/runs/p1.build-a2"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory/runs/p1.build-a1/result.json"), JSON.stringify({ summary: "a", artifacts: ["x.md"] }));
    writeFileSync(join(ctx.root, ".factory/runs/p1.build-a2/result.json"), JSON.stringify({ summary: "b", artifacts: ["y.md"] }));

    writeFileSync(join(ctx.root, ".factory/events.jsonl"), [
      env(1, "released", { plan_id: "p1", task_id: "p1.build", run_id: "p1.build-a1", role: "writer", status: "released", attempt: 1 }),
      env(2, "released", { plan_id: "p1", task_id: "p1.build", run_id: "p1.build-a2", role: "writer", status: "released", attempt: 2 }),
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const f1 = join(ctx.root, "score1.json");
    const f2 = join(ctx.root, "score2.json");
    writeFileSync(f1, JSON.stringify({ flagged: true, citation: "artifacts/post.md:1" }));
    writeFileSync(f2, JSON.stringify({ flagged: false, citation: "artifacts/post.md:2" }));
    expect((await cli(ctx, "score", "record", "generic-padding", "p1.build-a1", f1)).code).toBe(0);
    expect((await cli(ctx, "score", "record", "generic-padding", "p1.build-a2", f2)).code).toBe(0);

    const out = JSON.parse((await cli(ctx, "stats")).out) as { scorers: Record<string, { sampled: number; flagged: number; rate: number | null }> };
    expect(out.scorers["generic-padding"]).toEqual({ sampled: 2, flagged: 1, rate: 0.5 });
  });

  test("AC-7 SKILL.md points at START-HERE.md", () => {
    expect(readFileSync(join(ROOT, "SKILL.md"), "utf8")).toContain("START-HERE.md");
  });
  test("AC-7 README Examples table has 6 data rows", () => {
    const md = readFileSync(join(ROOT, "README.md"), "utf8");
    const section = md.split(/^## Examples$/m)[1]?.split(/^## /m)[0] ?? "";
    const rows = section.split("\n").filter((l) => l.startsWith("|"));
    expect(rows.length - 2).toBe(6);
  });
  test("example READMEs are at most 40 lines", () => {
    for (const dir of DIRS) expect(readFileSync(join(EX, dir, "README.md"), "utf8").trimEnd().split("\n").length).toBeLessThanOrEqual(40);
  });
});
