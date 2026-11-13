import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx } from "./helpers";
import { confirmFor } from "./helpers";
import { renderAgentsMd } from "../src/render";

const REPO = join(import.meta.dir, "..");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const SHA = "a".repeat(40);

async function started(options: { checkpoints?: boolean; releaseCommand?: string; plan?: string } = {}) {
  const ctx = mkCtx();
  const d = draft(ctx, (cfg) => {
    cfg.release = { command: options.releaseCommand ?? "true" };
    if (options.checkpoints) cfg.verify = { checkpoints: "on" };
  });
  expect((await cli(ctx, "init", "--from", d)).code).toBe(0);

  const planPath = join(ctx.root, "plan.yaml");
  writeFileSync(
    planPath,
    options.plan
      ?? `id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: task\n    checks: [tests-pass]\n    rubric:\n      - { id: R1, criterion: crit }\n`,
  );
  expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  return ctx;
}

async function pull(ctx: ReturnType<typeof mkCtx>) {
  return JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string; capsule: string };
}

async function unblockTask(ctx: ReturnType<typeof mkCtx>, taskId: string) {
  const confirm = await confirmFor(ctx, "blocked", taskId);
  const prevRun = process.env.EFK_RUN_ID;
  const prevCapsule = process.env.EFK_CAPSULE_PATH;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
  try {
    return await cli(ctx, "unblock", taskId, "--confirm", confirm);
  } finally {
    if (prevRun === undefined) delete process.env.EFK_RUN_ID;
    else process.env.EFK_RUN_ID = prevRun;
    if (prevCapsule === undefined) delete process.env.EFK_CAPSULE_PATH;
    else process.env.EFK_CAPSULE_PATH = prevCapsule;
  }
}

describe("self-102 retry reuses branch+PR", () => {
  test("AC-1: continue.json carries {branch,pr} only for valid prior branch and positive integer PR", async () => {
    const cases: Array<{
      pr: Record<string, unknown>;
      expected: string | null;
    }> = [
      { pr: { number: 7, branch: "x", head_sha: SHA }, expected: '{"branch":"x","pr":7}' },
      { pr: { branch: "x", head_sha: SHA }, expected: '{"branch":"x"}' },
      { pr: { number: 0, branch: "x", head_sha: SHA }, expected: '{"branch":"x"}' },
      { pr: { number: -2, branch: "x", head_sha: SHA }, expected: '{"branch":"x"}' },
      { pr: { number: 3.5, branch: "x", head_sha: SHA }, expected: '{"branch":"x"}' },
      { pr: { number: "7", branch: "x", head_sha: SHA }, expected: '{"branch":"x"}' },
      { pr: { number: 7, branch: "", head_sha: SHA }, expected: null },
      { pr: { number: 7, branch: "main", head_sha: SHA }, expected: null },
    ];

    for (const c of cases) {
      const ctx = await started();
      const a1 = await pull(ctx);
      const art = join(ctx.root, ".factory", "artifacts", a1.run_id);
      mkdirSync(art, { recursive: true });
      writeFileSync(join(art, "pr.json"), JSON.stringify(c.pr));
      expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

      const a2 = await pull(ctx);
      const cont = join(ctx.root, ".factory", "runs", a2.run_id, "continue.json");
      if (c.expected === null) {
        expect(existsSync(cont)).toBe(false);
      } else {
        expect(existsSync(cont)).toBe(true);
        expect(readFileSync(cont, "utf8").trim()).toBe(c.expected);
      }
    }
  });

  test("AC-2: retry capsule continue wording uses PR-aware sentence and no legacy open-a-new-PR line", async () => {
    const withPr = await started();
    const a1 = await pull(withPr);
    const art1 = join(withPr.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art1, { recursive: true });
    writeFileSync(join(art1, "pr.json"), JSON.stringify({ number: 7, branch: "x", head_sha: SHA }));
    expect(errCode(await cli(withPr, "submit", a1.run_id))).toBe("RESULT_INVALID");
    const a2 = await pull(withPr);
    const capWithPr = readFileSync(join(withPr.root, a2.capsule), "utf8");
    const continueWithPr = capWithPr.split("\n").find((line) => line.includes("Continue on branch x (already checked out)")) ?? "";
    expect(continueWithPr).toBe("Continue on branch x (already checked out) and its PR #7: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #7 is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.");
    expect(continueWithPr).not.toContain("Continue from branch x; open a new PR; fix the listed failures first.");

    const noPr = await started();
    const b1 = await pull(noPr);
    const art2 = join(noPr.root, ".factory", "artifacts", b1.run_id);
    mkdirSync(art2, { recursive: true });
    writeFileSync(join(art2, "pr.json"), JSON.stringify({ branch: "x", head_sha: SHA }));
    expect(errCode(await cli(noPr, "submit", b1.run_id))).toBe("RESULT_INVALID");
    const b2 = await pull(noPr);
    const capNoPr = readFileSync(join(noPr.root, b2.capsule), "utf8");
    const continueNoPr = capNoPr.split("\n").find((line) => line.includes("Continue on branch x (already checked out)")) ?? "";
    expect(continueNoPr).toBe("Continue on branch x (already checked out): push to it, never force-push; open a draft PR from it if none is open. Write pr.json with that PR number and the pushed head SHA.");
    expect(continueNoPr).not.toContain("Continue from branch x; open a new PR; fix the listed failures first.");
  });

  test("AC-3 with-pr: checkpoint retry capsule reuses prior branch and PR number", async () => {
    const plan = `id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: task\n    checks: [tests-pass]\n    rubric:\n      - { id: AC-1, criterion: first }\n      - { id: AC-2, criterion: second }\n`;
    const ctx = await started({ checkpoints: true, plan });

    const a1 = await pull(ctx);
    const art = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art, { recursive: true });
    const relPr = `.factory/artifacts/${a1.run_id}/pr.json`;
    writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 123, branch: "efk/run-branch-a1", head_sha: SHA }));
    writeFileSync(join(ctx.root, ".factory", "runs", a1.run_id, "result.json"), JSON.stringify({ summary: "cp", artifacts: [relPr], checkpoint: { criteria: ["AC-1"] } }));
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const verdict = join(ctx.root, "v.json");
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "AC-1", score: 1, citation: "ok" }] }));
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);

    const a2 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, a2.capsule), "utf8");
    const continueLine = cap.split("\n").find((line) => line.includes("Continue on branch efk/run-branch-a1 (already checked out)")) ?? "";
    expect(continueLine).toBe("Continue on branch efk/run-branch-a1 (already checked out) and its PR #123: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #123 is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.");
    expect(continueLine).not.toContain("Continue from branch efk/run-branch-a1; open a new PR");
  });

  test("AC-3 without-pr: checkpoint retry capsule reuses prior branch without forcing a PR number", async () => {
    const plan = `id: p1\ntier: AUTO\ntasks:\n  - id: build\n    role: engineer\n    description: task\n    checks: [tests-pass]\n    rubric:\n      - { id: AC-1, criterion: first }\n      - { id: AC-2, criterion: second }\n`;
    const ctx = await started({ checkpoints: true, plan });

    const a1 = await pull(ctx);
    const art = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art, { recursive: true });
    const relPr = `.factory/artifacts/${a1.run_id}/pr.json`;
    writeFileSync(join(art, "pr.json"), JSON.stringify({ branch: "efk/run-branch-a1", head_sha: SHA }));
    writeFileSync(join(ctx.root, ".factory", "runs", a1.run_id, "result.json"), JSON.stringify({ summary: "cp", artifacts: [relPr], checkpoint: { criteria: ["AC-1"] } }));
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const verdict = join(ctx.root, "v.json");
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "AC-1", score: 1, citation: "ok" }] }));
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);

    const a2 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, a2.capsule), "utf8");
    const continueLine = cap.split("\n").find((line) => line.includes("Continue on branch efk/run-branch-a1 (already checked out)")) ?? "";
    expect(continueLine).toBe("Continue on branch efk/run-branch-a1 (already checked out): push to it, never force-push; open a draft PR from it if none is open. Write pr.json with that PR number and the pushed head SHA.");
    expect(continueLine).not.toContain("Continue from branch efk/run-branch-a1; open a new PR");
  });

  test("AC-4: merge-conflict retry first Previous attempt line uses new same-branch/PR instruction", async () => {
    const ctx = mkCtx();
    const draftPath = join(ctx.root, "draft.yaml");
    writeFileSync(
      draftPath,
      `name: software\nindex: |\n  # Software factory\n  Plan a change, build it with tests, review it, release it.\napproval: tty\nroles:\n  - { id: tech-lead, stage: PLAN }\n  - { id: engineer, stage: PRODUCE }\n  - { id: reviewer, stage: VERIFY }\n  - { id: releaser, stage: RELEASE }\nchecks:\n  - { id: test-check, kind: script, command: "true" }\nrelease: { command: "exit 12" }\n`,
    );
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      `id: p1\ntier: AUTO\ntasks:\n  - id: t1\n    role: engineer\n    checks: [test-check]\n    description: task\n    rubric:\n      - id: R1\n        criterion: crit\n`,
    );
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const a1 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    const art = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art, { recursive: true });
    const relPr = `.factory/artifacts/${a1.run_id}/pr.json`;
    writeFileSync(join(art, "pr.json"), JSON.stringify({ branch: "x", head_sha: SHA }));
    writeFileSync(join(ctx.root, ".factory", "runs", a1.run_id, "result.json"), JSON.stringify({ summary: "ok", artifacts: [relPr] }));
    expect((await cli(ctx, "submit", a1.run_id)).code).toBe(0);

    const verdict = join(ctx.root, "v-pass.json");
    writeFileSync(verdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "ok" }] }));
    expect((await cli(ctx, "verify", a1.run_id, "--verdict", verdict)).code).toBe(0);
    expect((await cli(ctx, "release", a1.run_id)).code).toBe(0);

    const a2 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string; capsule: string };
    const cap = readFileSync(join(ctx.root, a2.capsule), "utf8");
    const expected = "- CONFLICT:main: merge conflict with main: start from your previous branch (continue.json), merge origin/main into it, resolve keeping both sides' behaviour, run all gates, push to the same branch and PR (never force-push)";
    const prevSection = cap.split(`## Previous attempt (${a1.run_id})`)[1] ?? "";
    expect(prevSection.trim().split("\n")[0]).toBe(expected);
    expect(prevSection).not.toContain("open a new PR");
  });

  test("AC-1 (self-106): attempt 3 falls back to newest earlier attempt with branch+PR when attempt 2 has no pr.json", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    const art1 = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art1, { recursive: true });
    writeFileSync(join(art1, "pr.json"), JSON.stringify({ number: 7, branch: "x", head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

    const a2 = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", a2.run_id))).toBe("RESULT_INVALID");
    expect((await unblockTask(ctx, "p1.build")).code).toBe(0);

    const a3 = await pull(ctx);
    const continuePath = join(ctx.root, ".factory", "runs", a3.run_id, "continue.json");
    expect(existsSync(continuePath)).toBe(true);
    expect(readFileSync(continuePath, "utf8").trim()).toBe('{"branch":"x","pr":7}');

    const cap = readFileSync(join(ctx.root, a3.capsule), "utf8");
    const continueLine = cap.split("\n").find((line) => line.includes("Continue on branch x (already checked out)")) ?? "";
    expect(continueLine).toBe("Continue on branch x (already checked out) and its PR #7: merge origin/main into it if needed, commit, push to the same branch, never force-push, and do not open a new PR. If PR #7 is not OPEN, open a new draft PR from this branch. Write pr.json with the PR number you pushed to and the pushed head SHA.");
  });

  test("AC-2 (self-106): attempt 3 uses newest earlier attempt that has a valid branch", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    const art1 = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art1, { recursive: true });
    writeFileSync(join(art1, "pr.json"), JSON.stringify({ number: 7, branch: "x", head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

    const a2 = await pull(ctx);
    const art2 = join(ctx.root, ".factory", "artifacts", a2.run_id);
    mkdirSync(art2, { recursive: true });
    writeFileSync(join(art2, "pr.json"), JSON.stringify({ number: 9, branch: "y", head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a2.run_id))).toBe("RESULT_INVALID");
    expect((await unblockTask(ctx, "p1.build")).code).toBe(0);

    const a3 = await pull(ctx);
    const continuePath = join(ctx.root, ".factory", "runs", a3.run_id, "continue.json");
    expect(existsSync(continuePath)).toBe(true);
    expect(readFileSync(continuePath, "utf8").trim()).toBe('{"branch":"y","pr":9}');
  });

  test("AC-3 (self-106): attempt 3 skips invalid branch in newer attempt and keeps latest valid older attempt", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    const art1 = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art1, { recursive: true });
    writeFileSync(join(art1, "pr.json"), JSON.stringify({ number: 7, branch: "x", head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

    const a2 = await pull(ctx);
    const art2 = join(ctx.root, ".factory", "artifacts", a2.run_id);
    mkdirSync(art2, { recursive: true });
    writeFileSync(join(art2, "pr.json"), JSON.stringify({ branch: "main", number: 8, head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a2.run_id))).toBe("RESULT_INVALID");
    expect((await unblockTask(ctx, "p1.build")).code).toBe(0);

    const a3 = await pull(ctx);
    const continuePath = join(ctx.root, ".factory", "runs", a3.run_id, "continue.json");
    expect(existsSync(continuePath)).toBe(true);
    expect(readFileSync(continuePath, "utf8").trim()).toBe('{"branch":"x","pr":7}');
  });

  test("AC-4 (self-106): attempt 3 has no continue.json when no earlier attempt has pr.json", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

    const a2 = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", a2.run_id))).toBe("RESULT_INVALID");
    expect((await unblockTask(ctx, "p1.build")).code).toBe(0);

    const a3 = await pull(ctx);
    const continuePath = join(ctx.root, ".factory", "runs", a3.run_id, "continue.json");
    expect(existsSync(continuePath)).toBe(false);
  });

  test("AC-5 (self-106): Previous attempt section still points to immediate attempt N-1", async () => {
    const ctx = await started();

    const a1 = await pull(ctx);
    const art1 = join(ctx.root, ".factory", "artifacts", a1.run_id);
    mkdirSync(art1, { recursive: true });
    writeFileSync(join(art1, "pr.json"), JSON.stringify({ number: 7, branch: "x", head_sha: SHA }));
    expect(errCode(await cli(ctx, "submit", a1.run_id))).toBe("RESULT_INVALID");

    const a2 = await pull(ctx);
    expect(errCode(await cli(ctx, "submit", a2.run_id))).toBe("RESULT_INVALID");
    expect((await unblockTask(ctx, "p1.build")).code).toBe(0);

    const a3 = await pull(ctx);
    const cap = readFileSync(join(ctx.root, a3.capsule), "utf8");
    expect(cap).toContain(`## Previous attempt (${a2.run_id})`);
    expect(cap).not.toContain(`## Previous attempt (${a1.run_id})`);
  });

  test("AC-9: close-superseded keeps shared PR number across attempts open", () => {
    const root = tmp("efk-reuse-pr-");
    mkdirSync(join(root, ".factory", "artifacts", "t1-a1"), { recursive: true });
    mkdirSync(join(root, ".factory", "artifacts", "t1-a2"), { recursive: true });
    writeFileSync(join(root, ".factory", "board.json"), JSON.stringify({ state_version: 1, tasks: { t1: { task_id: "t1", run_id: "t1-a2" } } }));
    writeFileSync(join(root, ".factory", "artifacts", "t1-a1", "pr.json"), JSON.stringify({ number: 101, branch: "x", head_sha: SHA }));
    writeFileSync(join(root, ".factory", "artifacts", "t1-a2", "pr.json"), JSON.stringify({ number: 101, branch: "x", head_sha: SHA }));

    const fakeGhDir = tmp("fake-gh-");
    const logFile = join(fakeGhDir, "calls.log");
    writeFileSync(
      join(fakeGhDir, "gh"),
      `#!/bin/sh
echo "$*" >> "${logFile}"
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  printf '{"state":"OPEN","headRefName":"x"}\n'
  exit 0
fi
exit 0
`,
    );
    chmodSync(join(fakeGhDir, "gh"), 0o755);

    const r = Bun.spawnSync(["bun", join(REPO, "factory", "close-superseded.ts")], {
      cwd: root,
      env: { ...process.env, PATH: `${fakeGhDir}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    expect(calls).not.toContain("pr close");
  });

  test("AC-10: docs and prompts say retries continue previous branch and PR, and AGENTS matches render output", () => {
    const factoryMd = readFileSync(join(REPO, "FACTORY.md"), "utf8");
    const docsRef = readFileSync(join(REPO, "docs", "reference.md"), "utf8");
    const agents = readFileSync(join(REPO, "AGENTS.md"), "utf8");
    const factoryYaml = readFileSync(join(REPO, ".factory", "config", "factory.yaml"), "utf8");

    expect(factoryMd).toContain("continue on that same branch and push updates to the same PR");
    expect(docsRef).toContain("Retries now also reuse the same branch and PR when possible");
    expect(factoryYaml).toContain("Headless runs already start inside a worktree on `efk/run-<run>`, or on the continue branch on a retry");
    expect(factoryYaml).toContain("On a retry, the capsule's Continue line wins: push to that branch and PR instead of branching off main and opening a new PR.");

    const cfg = Bun.YAML.parse(factoryYaml) as { approval?: "tty" | "chat"; plan_review?: { required?: boolean } };
    const expectedAgents = renderAgentsMd(factoryMd, cfg.approval ?? "tty", cfg.plan_review?.required === true);
    expect(agents).toBe(expectedAgents);
  });
});
