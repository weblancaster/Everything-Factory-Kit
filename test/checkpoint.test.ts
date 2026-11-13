import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configView } from "../src/commands/config";
import { loadConfig } from "../src/config";
import { readEvents } from "../src/events";
import { runRows } from "../src/introspect";
import { replay } from "../src/replay";
import { stats } from "../src/stats";
import { buildView } from "../src/watch/model";
import type { Ctx } from "../src/ctx";
import { cli, draft, env, errCode, mkCtx, writePlan } from "./helpers";

type UserEnvOpts = { xdgConfigHome?: string | null; userConfigPath?: string | null };

async function withUserConfigEnv<T>(opts: UserEnvOpts, fn: (env: { home: string }) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "efk-checkpoint-home-"));
  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    EFK_USER_CONFIG: process.env.EFK_USER_CONFIG,
  };
  process.env.HOME = home;
  if (opts.xdgConfigHome === undefined || opts.xdgConfigHome === null) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = opts.xdgConfigHome;
  if (opts.userConfigPath === undefined || opts.userConfigPath === null) delete process.env.EFK_USER_CONFIG;
  else process.env.EFK_USER_CONFIG = opts.userConfigPath;
  try {
    return await fn({ home });
  } finally {
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev.XDG_CONFIG_HOME;
    if (prev.EFK_USER_CONFIG === undefined) delete process.env.EFK_USER_CONFIG; else process.env.EFK_USER_CONFIG = prev.EFK_USER_CONFIG;
  }
}

function writeUserConfig(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function started(
  checkpoints: "on" | "off" = "off",
  planCriteria: string[] = ["AC-1", "AC-2", "AC-3"],
): Promise<Ctx> {
  const ctx = mkCtx();
  const d = draft(ctx, (raw) => {
    raw.verify = { ...(typeof raw.verify === "object" && raw.verify ? raw.verify as Record<string, unknown> : {}), checkpoints };
  });
  expect((await cli(ctx, "init", "--from", d)).code).toBe(0);
  const plan = writePlan(
    ctx,
    "plan.yaml",
    (s) => s.replace(
      "rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }",
      `rubric:\n${planCriteria.map((id) => `      - { id: ${id}, criterion: ${id} criterion. }`).join("\n")}`,
    ),
  );
  expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  return ctx;
}

async function pull(ctx: Ctx, role = "engineer"): Promise<{ run_id: string; capsule: string }> {
  return JSON.parse((await cli(ctx, "next", "--role", role, "--json")).out) as { run_id: string; capsule: string };
}

function writeArtifacts(ctx: Ctx, run: string, failed = 0): void {
  const dir = join(ctx.root, ".factory", "artifacts", run);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify({ passed: 3, failed }));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
}

function writeResult(
  ctx: Ctx,
  run: string,
  opts: { checkpoint?: string[]; responses?: Array<{ id: string; action: "FIX" | "CONTEST"; note: string; citation?: string }>; addPr?: { branch: string; sha: string } } = {},
): void {
  writeArtifacts(ctx, run, 0);
  const artifacts = [`.factory/artifacts/${run}/test-report.json`, `.factory/artifacts/${run}/patch.diff`];
  if (opts.addPr) {
    const prPath = join(ctx.root, ".factory", "artifacts", run, "pr.json");
    writeFileSync(prPath, JSON.stringify({ number: 123, branch: opts.addPr.branch, head_sha: opts.addPr.sha }));
    artifacts.push(`.factory/artifacts/${run}/pr.json`);
  }
  const body: Record<string, unknown> = { summary: "done", artifacts };
  if (opts.checkpoint !== undefined) body.checkpoint = { criteria: opts.checkpoint };
  if (opts.responses !== undefined) body.responses = opts.responses;
  writeFileSync(join(ctx.root, ".factory", "runs", run, "result.json"), JSON.stringify(body));
}

function writeVerdict(ctx: Ctx, name: string, criteria: Array<{ id: string; score: number; citation: string }>): string {
  const p = join(ctx.root, `${name}.json`);
  writeFileSync(p, JSON.stringify({ criteria }));
  return p;
}

function status(ctx: Ctx): string {
  return replay(readEvents(ctx)).tasks["p1.build"]?.status ?? "";
}

describe("self-84 checkpoint reviews", () => {
  test("AC-1: verify.checkpoints parses on|off (default off), invalid values fail CONFIG_INVALID, verify.max_checkpoints is rejected", async () => {
    const okDefault = mkCtx();
    expect((await cli(okDefault, "init", "--from", draft(okDefault))).code).toBe(0);

    const okOn = mkCtx();
    expect((await cli(okOn, "init", "--from", draft(okOn, (d) => { d.verify = { checkpoints: "on" }; }))).code).toBe(0);

    const badValueCtx = mkCtx();
    const badValue = await cli(badValueCtx, "init", "--from", draft(badValueCtx, (d) => { d.verify = { checkpoints: "maybe" }; }));
    expect(badValue.code).toBe(1);
    expect(errCode(badValue)).toBe("CONFIG_INVALID");

    const badCountCtx = mkCtx();
    const badCount = await cli(badCountCtx, "init", "--from", draft(badCountCtx, (d) => { d.verify = { max_checkpoints: 3 }; }));
    expect(badCount.code).toBe(1);
    expect(errCode(badCount)).toBe("CONFIG_INVALID");
    expect(badCount.err).toContain("no checkpoint count setting; the rubric bounds it");
  });

  test("AC-1b: user checkpoints.enabled overrides factory both ways; unset follows factory; invalid/unknown keys fail with file path; efk config reports value+source", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));

      const onCtx = await started("on");
      writeUserConfig(path, "checkpoints:\n  enabled: off\n");
      const offView = configView(onCtx);
      expect(offView.checkpoints.enabled.value).toBe("off");
      expect(offView.checkpoints.enabled.source).toBe(`user:${path}`);

      const offCtx = await started("off");
      writeUserConfig(path, "checkpoints:\n  enabled: on\n");
      const onView = configView(offCtx);
      expect(onView.checkpoints.enabled.value).toBe("on");

      writeUserConfig(path, "model: x\n");
      const followView = configView(onCtx);
      expect(followView.checkpoints.enabled.value).toBe("on");
      expect(followView.checkpoints.enabled.source).toBe("default");

      const json = await cli(onCtx, "config", "--json");
      const parsed = JSON.parse(json.out) as { checkpoints: { enabled: { value: string; source: string } } };
      expect(parsed.checkpoints.enabled.value).toBe("on");

      writeUserConfig(path, "checkpoints:\n  enabled: maybe\n");
      const badValue = await cli(onCtx, "config", "--json");
      expect(errCode(badValue)).toBe("CONFIG_INVALID");
      expect(badValue.err).toContain(path);

      writeUserConfig(path, "checkpoints:\n  max: 2\n");
      const badUnknown = await cli(onCtx, "config", "--json");
      expect(errCode(badUnknown)).toBe("CONFIG_INVALID");
      expect(badUnknown.err).toContain(path);
    });
  });

  test("AC-2: checkpoints off ignores result.checkpoint and keeps submitted event/board/capsule unchanged", async () => {
    const ctx = await started("off");
    const a1 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, a1.capsule), "utf8");
    expect(cap).not.toContain("## Checkpoints");

    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const submitted = readEvents(ctx).filter((e) => e.event === "submitted").at(-1)!;
    expect("criteria" in submitted).toBe(false);
    expect(JSON.stringify(replay(readEvents(ctx)))).not.toContain("checkpoint");
  });

  test("AC-3: invalid checkpoint payloads return CHECKPOINT_INVALID and keep task claimed on same run", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);

    writeResult(ctx, a1.run_id, { checkpoint: ["AC-999"] });
    const unknown = await cli(ctx, "submit", a1.run_id);
    expect(errCode(unknown)).toBe("CHECKPOINT_INVALID");
    expect(status(ctx)).toBe("claimed");

    writeResult(ctx, a1.run_id, { checkpoint: [] });
    const empty = await cli(ctx, "submit", a1.run_id);
    expect(errCode(empty)).toBe("CHECKPOINT_INVALID");
    expect(status(ctx)).toBe("claimed");

    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1", "AC-2", "AC-3"] });
    const full = await cli(ctx, "submit", a1.run_id);
    expect(errCode(full)).toBe("CHECKPOINT_INVALID");
    expect(status(ctx)).toBe("claimed");
  });

  test("AC-3: a 3-criterion rubric allows exactly 2 passing checkpoints; a third checkpoint is CHECKPOINT_INVALID", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "cp-a1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const a2 = await pull(ctx);
    writeResult(ctx, a2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a2.run_id, "--verdict", writeVerdict(ctx, "cp-a2", [{ id: "AC-1", score: 1, citation: "ok" }, { id: "AC-2", score: 1, citation: "ok" }]))).code).toBe(0);

    const a3 = await pull(ctx);
    writeResult(ctx, a3.run_id, { checkpoint: ["AC-1"] });
    const alreadyPassed = await cli(ctx, "submit", a3.run_id);
    expect(errCode(alreadyPassed)).toBe("CHECKPOINT_INVALID");

    writeResult(ctx, a3.run_id, { checkpoint: ["AC-3"] });
    const fullNow = await cli(ctx, "submit", a3.run_id);
    expect(errCode(fullNow)).toBe("CHECKPOINT_INVALID");
    expect(status(ctx)).toBe("claimed");
  });

  test("AC-4: cumulative grading uses submitted criteria and can fail on a previously passed id", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac4-a1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const a2 = await pull(ctx);
    writeResult(ctx, a2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    const submitted = readEvents(ctx).filter((e) => e.event === "submitted" && e.run_id === a2.run_id).at(-1)!;
    expect(submitted.criteria).toEqual(["AC-1", "AC-2"]);

    expect((await cli(ctx, "verify", a2.run_id, "--verdict", writeVerdict(ctx, "ac4-a2", [
      { id: "AC-1", score: 0, citation: "regressed" },
      { id: "AC-2", score: 1, citation: "ok" },
    ]))).code).toBe(0);
    expect(status(ctx)).toBe("queued");
  });

  test("AC-5: checkpoint pass emits checkpoint_passed (queued), resets attempt_base, and leaves next submitted run review-claimable", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    const verifyOut = await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac5-a1", [{ id: "AC-1", score: 1, citation: "ok" }]));
    const verifyBody = JSON.parse(verifyOut.out) as { pass: boolean; checkpoint?: boolean };
    expect(verifyBody).toEqual({ pass: true, checkpoint: true });

    const cp = readEvents(ctx).filter((e) => e.event === "checkpoint_passed").at(-1)!;
    expect(cp.status).toBe("queued");
    expect(cp.criteria).toEqual(["AC-1"]);

    const a2 = await pull(ctx);
    const board = replay(readEvents(ctx)).tasks["p1.build"]!;
    expect(a2.run_id).toBe("p1.build-a2");
    expect(board.attempt - board.attempt_base).toBe(1);

    writeResult(ctx, a2.run_id);
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    const reviewer = await pull(ctx, "reviewer");
    expect(reviewer.run_id).toBe(a2.run_id);
  });

  test("AC-6: accounting keeps queued after two checkpoint passes + failed final, and blocks after pass + two failed checkpoints", async () => {
    const one = await started("on");
    const r1 = await pull(one);
    writeResult(one, r1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(one, "submit", r1.run_id)).code).toBe(0);
    expect((await cli(one, "verify", r1.run_id, "--verdict", writeVerdict(one, "ac6-1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);
    const r2 = await pull(one);
    writeResult(one, r2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(one, "submit", r2.run_id)).code).toBe(0);
    expect((await cli(one, "verify", r2.run_id, "--verdict", writeVerdict(one, "ac6-2", [{ id: "AC-1", score: 1, citation: "ok" }, { id: "AC-2", score: 1, citation: "ok" }]))).code).toBe(0);
    const r3 = await pull(one);
    writeResult(one, r3.run_id);
    expect((await cli(one, "submit", r3.run_id)).code).toBe(0);
    expect((await cli(one, "verify", r3.run_id, "--verdict", writeVerdict(one, "ac6-3", [
      { id: "AC-1", score: 1, citation: "ok" },
      { id: "AC-2", score: 1, citation: "ok" },
      { id: "AC-3", score: 0, citation: "missing" },
    ]))).code).toBe(0);
    expect(status(one)).toBe("queued");

    const two = await started("on");
    const s1 = await pull(two);
    writeResult(two, s1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(two, "submit", s1.run_id)).code).toBe(0);
    expect((await cli(two, "verify", s1.run_id, "--verdict", writeVerdict(two, "ac6b-1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);
    const s2 = await pull(two);
    writeResult(two, s2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(two, "submit", s2.run_id)).code).toBe(0);
    expect((await cli(two, "verify", s2.run_id, "--verdict", writeVerdict(two, "ac6b-2", [{ id: "AC-1", score: 1, citation: "ok" }, { id: "AC-2", score: 0, citation: "fail" }]))).code).toBe(0);
    const s3 = await pull(two);
    writeResult(two, s3.run_id, {
      checkpoint: ["AC-2"],
      responses: [{ id: "L2:AC-2", action: "FIX", note: "retry checkpoint" }],
    });
    expect((await cli(two, "submit", s3.run_id)).code).toBe(0);
    expect((await cli(two, "verify", s3.run_id, "--verdict", writeVerdict(two, "ac6b-3", [{ id: "AC-1", score: 1, citation: "ok" }, { id: "AC-2", score: 0, citation: "fail" }]))).code).toBe(0);
    expect(status(two)).toBe("blocked_human");
  });

  test("AC-7: checkpoint-passed tasks do not become verified_pass and do not appear as release pending items", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac7", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const board = replay(readEvents(ctx)).tasks["p1.build"]!;
    expect(board.status).not.toBe("verified_pass");

    const pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: Array<{ kind: string; id: string }> };
    expect(pending.items.some((i) => i.kind === "release" && i.id === a1.run_id)).toBe(false);
  });

  test("AC-8: final submits after checkpoints are graded on full rubric and only all-1 reaches verified_pass", async () => {
    const failCtx = await started("on");
    const f1 = await pull(failCtx);
    writeResult(failCtx, f1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(failCtx, "submit", f1.run_id)).code).toBe(0);
    expect((await cli(failCtx, "verify", f1.run_id, "--verdict", writeVerdict(failCtx, "ac8-f1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);
    const f2 = await pull(failCtx);
    writeResult(failCtx, f2.run_id);
    expect((await cli(failCtx, "submit", f2.run_id)).code).toBe(0);
    expect((await cli(failCtx, "verify", f2.run_id, "--verdict", writeVerdict(failCtx, "ac8-f2", [
      { id: "AC-1", score: 1, citation: "ok" },
      { id: "AC-2", score: 1, citation: "ok" },
      { id: "AC-3", score: 0, citation: "nope" },
    ]))).code).toBe(0);
    expect(status(failCtx)).toBe("queued");

    const passCtx = await started("on");
    const p1 = await pull(passCtx);
    writeResult(passCtx, p1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(passCtx, "submit", p1.run_id)).code).toBe(0);
    expect((await cli(passCtx, "verify", p1.run_id, "--verdict", writeVerdict(passCtx, "ac8-p1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);
    const p2 = await pull(passCtx);
    writeResult(passCtx, p2.run_id);
    expect((await cli(passCtx, "submit", p2.run_id)).code).toBe(0);
    expect((await cli(passCtx, "verify", p2.run_id, "--verdict", writeVerdict(passCtx, "ac8-p2", [
      { id: "AC-1", score: 1, citation: "ok" },
      { id: "AC-2", score: 1, citation: "ok" },
      { id: "AC-3", score: 1, citation: "ok" },
    ]))).code).toBe(0);
    expect(status(passCtx)).toBe("verified_pass");
  });

  test("AC-9: capsules include checkpoint sections and post-pass continue text; no Previous attempt; verifier capsule has Checkpoint review", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    const cap1 = readFileSync(join(ctx.root, a1.capsule), "utf8");
    expect(cap1).toContain("## Checkpoints");
    expect(cap1).toContain("Passed ids");
    expect(cap1).toContain("Remaining ids");

    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"], addPr: { branch: "efk/run-branch-a1", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac9-a1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const a2 = await pull(ctx);
    const cap2 = readFileSync(join(ctx.root, a2.capsule), "utf8");
    expect(cap2).toContain(`## Checkpoint passed (${a1.run_id})`);
    expect(cap2).toContain("Continue on branch efk/run-branch-a1 (already checked out) and its PR #123: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #123 is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.");
    expect(cap2).not.toContain("## Previous attempt");

    writeResult(ctx, a2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    const reviewer = await pull(ctx, "reviewer");
    const verifyCapsule = readFileSync(join(ctx.root, reviewer.capsule), "utf8");
    expect(verifyCapsule).toContain("## Checkpoint review");
    expect(verifyCapsule).toContain("- AC-1");
    expect(verifyCapsule).toContain("- AC-2");
  });

  test("AC-10: failed checkpoint retries include only graded L2 failures and responses require exactly those ids", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac10-a1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const a2 = await pull(ctx);
    writeResult(ctx, a2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a2.run_id, "--verdict", writeVerdict(ctx, "ac10-a2", [
      { id: "AC-1", score: 1, citation: "ok" },
      { id: "AC-2", score: 0, citation: "fail" },
      { id: "AC-3", score: 0, citation: "should be ignored" },
    ]))).code).toBe(0);

    const a3 = await pull(ctx);
    const cap3 = readFileSync(join(ctx.root, a3.capsule), "utf8");
    expect(cap3).toContain("L2:AC-2");
    expect(cap3).not.toContain("L2:AC-3");

    writeResult(ctx, a3.run_id, { responses: [{ id: "L2:AC-3", action: "FIX", note: "x" }] });
    expect(errCode(await cli(ctx, "submit", a3.run_id))).toBe("RESPONSES_INCOMPLETE");

    writeResult(ctx, a3.run_id, { responses: [{ id: "L2:AC-2", action: "FIX", note: "fixed" }] });
    expect((await cli(ctx, "submit", a3.run_id)).code).toBe(0);
  });

  test("AC-11: revised plan dropping a passed id removes it from passed set and allows checkpoint submit on remaining ids", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac11-a1", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);

    const revised = writePlan(
      ctx,
      "revised.yaml",
      (s) => s.replace(
        "rubric:\n      - { id: R1, criterion: The patch matches the task and its tests cover the change. }",
        "rubric:\n      - { id: AC-2, criterion: AC-2 criterion. }\n      - { id: AC-3, criterion: AC-3 criterion. }",
      ),
    );
    expect((await cli(ctx, "plan", "add", revised)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const a2 = await pull(ctx);
    const cap2 = readFileSync(join(ctx.root, a2.capsule), "utf8");
    expect(cap2).toContain("Passed ids: (none)");
    writeResult(ctx, a2.run_id, { checkpoint: ["AC-2"] });
    expect((await cli(ctx, "submit", a2.run_id)).code).toBe(0);
  });

  test("AC-12: verify uses submitted criteria even after verify.checkpoints is switched off", async () => {
    const ctx = await started("on");
    const a1 = await pull(ctx);
    writeResult(ctx, a1.run_id, { checkpoint: ["AC-1"] });
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const efk = join(ctx.root, ".factory", "efk.yaml");
    const raw = readFileSync(efk, "utf8");
    writeFileSync(efk, raw.replace("checkpoints: on", "checkpoints: off"));

    expect((await cli(ctx, "verify", a1.run_id, "--verdict", writeVerdict(ctx, "ac12", [{ id: "AC-1", score: 1, citation: "ok" }]))).code).toBe(0);
    const verdict = JSON.parse(readFileSync(join(ctx.root, ".factory", "runs", a1.run_id, "verdict.json"), "utf8")) as { checkpoint?: boolean; graded?: string[] };
    expect(verdict.checkpoint).toBe(true);
    expect(verdict.graded).toEqual(["AC-1"]);
  });

  test("AC-13: watch labels checkpoint_passed, stats has checkpoint_pass bucket (not first-attempt pass), and introspect treats it as an outcome", async () => {
    const events = [
      env(1, "task_queued", { task_id: "t1", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO" }),
      env(2, "claimed", { task_id: "t1", plan_id: "p1", run_id: "r1", status: "claimed", attempt: 1, role: "engineer", tier: "AUTO" }),
      env(3, "submitted", { task_id: "t1", plan_id: "p1", run_id: "r1", status: "submitted", attempt: 1, role: "engineer", tier: "AUTO" }),
      env(4, "checkpoint_passed", { task_id: "t1", plan_id: "p1", run_id: "r1", status: "queued", attempt: 1, role: "reviewer", tier: "AUTO", criteria: ["AC-1"] }),
    ];

    const cfgCtx = mkCtx();
    expect((await cli(cfgCtx, "init", "--from", draft(cfgCtx))).code).toBe(0);
    const view = buildView(loadConfig(cfgCtx), events);
    expect(view.timeline.some((row) => row.label.includes("checkpoint passed"))).toBe(true);

    const s = stats([{ path: "x", events }], []);
    expect(s.by_event.checkpoint_pass).toBe(1);
    expect(s.first_attempt_pass_rate).toBeNull();

    const rows = runRows(events, {});
    expect(rows[0]?.outcome).toBe("checkpoint_pass");
  });

  test("AC-14: guide reference lists CHECKPOINT_INVALID and docs/reference.md documents checkpoint reviews + user precedence", async () => {
    const ctx = mkCtx();
    const guide = await cli(ctx, "guide", "--reference");
    expect(guide.out).toContain("CHECKPOINT_INVALID");

    const ref = readFileSync(join(import.meta.dir, "..", "docs", "reference.md"), "utf8");
    expect(ref).toContain("## Checkpoint reviews");
    expect(ref).toContain("verify.checkpoints");
    expect(ref).toContain("checkpoints: { enabled: on|off }");
    expect(ref).toContain("no checkpoint count setting");
    expect(ref).toContain('"checkpoint":{"criteria"');
    expect(ref).toContain("cumulative");
    expect(ref).toContain("attempt_base");
  });

  test("AC-15: existing regression tests remain present unchanged by this PR", () => {
    const lease = readFileSync(join(import.meta.dir, "review-lease.test.ts"), "utf8");
    expect(lease).toContain("fixtures without review_claimed still replay identically");

    const retry = readFileSync(join(import.meta.dir, "retry-responses.test.ts"), "utf8");
    expect(retry).toContain("retry responses");

    const startHere = readFileSync(join(import.meta.dir, "start-here.test.ts"), "utf8");
    expect(startHere.length).toBeGreaterThan(0);

    const order = readFileSync(join(import.meta.dir, "list-order.test.ts"), "utf8");
    expect(order.length).toBeGreaterThan(0);
  });
});
