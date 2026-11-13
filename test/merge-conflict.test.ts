import { describe, expect, test, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, mkCtx, confirmFor } from "./helpers";
import { readEvents } from "../src/events";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH", "EFK_ACTOR"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
afterEach(() => {
  for (const k of WORKER_VARS) delete process.env[k];
});
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

const REPO = join(import.meta.dir, "..");
const RELEASE_SCRIPT = join(REPO, "factory", "release.ts");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function makeDraft(opts: { approval?: string; releaseCmd?: string; requiresPr?: boolean } = {}): string {
  const approval = opts.approval ?? "tty";
  const releaseCmd = opts.releaseCmd ?? "exit 12";
  const reqPr = opts.requiresPr ? "\n    requires_pr: true" : "";
  return `name: software
index: |
  # Software factory
  Plan a change, build it with tests, review it, release it.
approval: ${approval}
roles:
  - id: tech-lead
    stage: PLAN
    env_allow: [PATH]
    body: lead
  - id: engineer
    stage: PRODUCE
    env_allow: [PATH]${reqPr}
    body: eng
  - id: reviewer
    stage: VERIFY
    env_allow: [PATH]
    body: rev
  - id: releaser
    stage: RELEASE
    env_allow: [PATH]
    body: rel
checks:
  - id: test-check
    kind: script
    command: "true"
release:
  command: "${releaseCmd}"
`;
}
function fakeGh(opts: { mergeable: string; head?: string; base?: string; state?: string }): {
  dir: string;
  log: string;
  env: (o: Record<string, string>) => Record<string, string>;
} {
  const dir = tmp("efk-fakegh-");
  const log = join(dir, "calls.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "pr view")
    state="${opts.state ?? "OPEN"}"
    [ -f "${dir}/merged" ] && state=MERGED
    head="${opts.head ?? SHA_A}"
    base="${opts.base ?? "main"}"
    mergeable="${opts.mergeable}"
    printf '{"headRefOid":"%s","headRefName":"feat","baseRefName":"%s","state":"%s","isDraft":false,"mergeCommit":{"oid":"m"},"mergeable":"%s"}\\n' "$head" "$base" "$state" "$mergeable" ;;
  "pr merge") touch "${dir}/merged" ;;
esac
exit 0
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, log, env: (o) => ({ PATH: `${dir}:${process.env.PATH ?? ""}`, ...o }) };
}

describe("self-63 merge conflict rebuild", () => {
  test("AC-1: A release.command fixture exiting 12 moves a verified_pass task to queued with error_code MERGE_CONFLICT", async () => {
    const ctx = mkCtx();
    const draft = join(ctx.root, "draft.yaml");
    writeFileSync(draft, makeDraft({ approval: "tty", releaseCmd: "exit 12" }));
    expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      `id: p1\ntier: AUTO\ntasks:\n  - id: t1\n    role: engineer\n    checks: [test-check]\n    description: task\n    rubric:\n      - id: R1\n        criterion: crit\n`,
    );
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const nextRes = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    const run1 = nextRes.run_id;
    mkdirSync(join(ctx.root, ".factory", "artifacts", run1), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", run1, "result.json"), JSON.stringify({ summary: "ok", artifacts: [] }));
    expect((await cli(ctx, "submit", run1)).code).toBe(0);

    const vPath = join(ctx.root, "verdict.json");
    writeFileSync(vPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
    expect((await cli(ctx, "verify", run1, "--verdict", vPath)).code).toBe(0);

    // Now task is verified_pass
    const boardBefore = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string }> };
    expect(boardBefore.tasks["p1.t1"]?.status).toBe("verified_pass");

    // Release should trigger the release command exiting 12
    const relRes = await cli(ctx, "release", run1);
    expect(relRes.code).toBe(0);

    const boardAfter = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; last_error: string | null }> };
    expect(boardAfter.tasks["p1.t1"]?.status).toBe("queued");
    expect(boardAfter.tasks["p1.t1"]?.last_error).toBe("MERGE_CONFLICT");

    const events = readEvents(ctx);
    const requeued = events.find((e) => e.event === "requeued" && e.task_id === "p1.t1");
    expect(requeued).toBeDefined();
    expect(requeued?.error_code).toBe("MERGE_CONFLICT");
    expect(requeued?.status).toBe("queued");
  });

  test("AC-2: After a MERGE_CONFLICT requeue on the task's 2nd attempt, the next attempt is claimable and a failing verify afterwards requeues instead of blocking (attempt budget reset)", async () => {
    const ctx = mkCtx();
    const draft = join(ctx.root, "draft.yaml");
    writeFileSync(draft, makeDraft({ approval: "tty", releaseCmd: "exit 12" }));
    expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      `id: p1\ntier: AUTO\ntasks:\n  - id: t1\n    role: engineer\n    checks: [test-check]\n    description: task\n    rubric:\n      - id: R1\n        criterion: crit\n`,
    );
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    // Attempt 1: fails verify -> requeues (attempt 1 used)
    const n1 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    mkdirSync(join(ctx.root, ".factory", "artifacts", n1.run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", n1.run_id, "result.json"), JSON.stringify({ summary: "a1", artifacts: [] }));
    await cli(ctx, "submit", n1.run_id);
    const failVerdict = join(ctx.root, "v-fail.json");
    writeFileSync(failVerdict, JSON.stringify({ criteria: [{ id: "R1", score: 0, citation: "c" }] }));
    await cli(ctx, "verify", n1.run_id, "--verdict", failVerdict);

    // Task is now queued for attempt 2
    let board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; attempt_base: number }> };
    expect(board.tasks["p1.t1"]?.attempt).toBe(1);
    expect(board.tasks["p1.t1"]?.attempt_base).toBe(0);

    // Attempt 2: passes verify, but release exits 12 (MERGE_CONFLICT)
    const n2 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    expect(n2.run_id).toBe("p1.t1-a2");
    mkdirSync(join(ctx.root, ".factory", "artifacts", n2.run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", n2.run_id, "result.json"), JSON.stringify({
      summary: "a2",
      artifacts: [],
      responses: [{ id: "L2:R1", action: "FIX", note: "addressed review failure" }],
    }));
    await cli(ctx, "submit", n2.run_id);
    const passVerdict = join(ctx.root, "v-pass.json");
    writeFileSync(passVerdict, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
    await cli(ctx, "verify", n2.run_id, "--verdict", passVerdict);

    // Release triggers exit 12 -> MERGE_CONFLICT requeue
    await cli(ctx, "release", n2.run_id);

    board = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string; attempt: number; attempt_base: number }> };
    expect(board.tasks["p1.t1"]?.status).toBe("queued");
    // attempt_base should equal attempt (2) so budget is reset!
    expect(board.tasks["p1.t1"]?.attempt_base).toBe(2);

    // Next attempt is claimable (attempt 3)
    const n3 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    expect(n3.run_id).toBe("p1.t1-a3");

    // A failing verify afterwards should requeue instead of blocking (since attempt 3 - attempt_base 2 = 1 < 2)
    mkdirSync(join(ctx.root, ".factory", "artifacts", n3.run_id), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "runs", n3.run_id, "result.json"), JSON.stringify({
      summary: "a3",
      artifacts: [],
      responses: [{ id: "CONFLICT:main", action: "FIX", note: "rebased onto main" }],
    }));
    await cli(ctx, "submit", n3.run_id);
    await cli(ctx, "verify", n3.run_id, "--verdict", failVerdict);

    const boardFinal = JSON.parse((await cli(ctx, "board")).out) as { tasks: Record<string, { status: string }> };
    expect(boardFinal.tasks["p1.t1"]?.status).toBe("queued");
  });

  test("AC-3: The next producer capsule after MERGE_CONFLICT contains the merge-conflict line first in Previous attempt and continue.json names the previous branch", async () => {
    const ctx = mkCtx();
    const draft = join(ctx.root, "draft.yaml");
    writeFileSync(draft, makeDraft({ approval: "tty", releaseCmd: "exit 12", requiresPr: true }));
    expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      `id: p1\ntier: AUTO\ntasks:\n  - id: t1\n    role: engineer\n    checks: [test-check]\n    description: task\n    rubric:\n      - id: R1\n        criterion: crit\n`,
    );
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);

    const n1 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    const artDir1 = join(ctx.root, ".factory", "artifacts", n1.run_id);
    mkdirSync(artDir1, { recursive: true });
    writeFileSync(join(artDir1, "pr.json"), JSON.stringify({ number: 42, branch: "efk/my-feature-branch", head_sha: SHA_A }));
    writeFileSync(join(ctx.root, ".factory", "runs", n1.run_id, "result.json"), JSON.stringify({ summary: "done", artifacts: [`.factory/artifacts/${n1.run_id}/pr.json`] }));
    await cli(ctx, "submit", n1.run_id);

    const vPath = join(ctx.root, "verdict.json");
    writeFileSync(vPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
    await cli(ctx, "verify", n1.run_id, "--verdict", vPath);

    // Release triggers exit 12 -> MERGE_CONFLICT
    await cli(ctx, "release", n1.run_id);

    // Next producer claims
    const n2 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string; capsule: string };
    const capsulePath = join(ctx.root, n2.capsule);
    const capContent = readFileSync(capsulePath, "utf8");

    const expectedLine =
      "- CONFLICT:main: merge conflict with main: start from your previous branch (continue.json), merge origin/main into it, resolve keeping both sides' behaviour, run all gates, push to the same branch and PR (never force-push)";

    expect(capContent).toContain("## Previous attempt (p1.t1-a1)");
    expect(capContent).toContain(expectedLine);

    // Check that the merge conflict line appears first in Previous attempt section
    const prevSection = capContent.split("## Previous attempt (p1.t1-a1)")[1]!;
    const firstBullet = prevSection.trim().split("\n")[0];
    expect(firstBullet).toBe(expectedLine);

    // Check continue.json names previous branch
    const continueJsonPath = join(ctx.root, ".factory", "runs", n2.run_id, "continue.json");
    expect(existsSync(continueJsonPath)).toBe(true);
    const continueJson = JSON.parse(readFileSync(continueJsonPath, "utf8")) as { branch: string };
    expect(continueJson.branch).toBe("efk/my-feature-branch");
  });

  test("AC-4: A HUMAN-tier task rebuilt after MERGE_CONFLICT appears again in efk pending as a release needing approval after it passes verify", async () => {
    const ctx = mkCtx();
    const draft = join(ctx.root, "draft.yaml");
    // approval: chat so pending gives confirm tokens
    writeFileSync(draft, makeDraft({ approval: "chat", releaseCmd: "exit 12", requiresPr: true }));
    expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);

    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(
      plan,
      `id: p1\ntier: HUMAN\ntasks:\n  - id: t1\n    role: engineer\n    checks: [test-check]\n    description: task\n    rubric:\n      - id: R1\n        criterion: crit\n`,
    );
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    const planConf = await confirmFor(ctx, "plan", "p1");
    expect((await cli(ctx, "approve", "p1", "--by-chat", "--quote", "approve p1", "--confirm", planConf)).code).toBe(0);

    // Attempt 1: submit, verify pass
    const n1 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    const artDir1 = join(ctx.root, ".factory", "artifacts", n1.run_id);
    mkdirSync(artDir1, { recursive: true });
    writeFileSync(join(artDir1, "pr.json"), JSON.stringify({ number: 50, branch: "efk/h1", head_sha: SHA_A }));
    writeFileSync(join(ctx.root, ".factory", "runs", n1.run_id, "result.json"), JSON.stringify({ summary: "done1", artifacts: [`.factory/artifacts/${n1.run_id}/pr.json`] }));
    await cli(ctx, "submit", n1.run_id);

    const vPath = join(ctx.root, "verdict.json");
    writeFileSync(vPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "c" }] }));
    await cli(ctx, "verify", n1.run_id, "--verdict", vPath);

    // Now pending has release for n1.run_id
    let pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    expect(pending.items.some((i) => i.kind === "release" && i.id === n1.run_id)).toBe(true);

    // Human approves release 1
    const rel1Conf = await confirmFor(ctx, "release", n1.run_id);
    // Release runs hook, which exits 12 -> MERGE_CONFLICT -> requeued
    await cli(ctx, "release", n1.run_id, "--by-chat", "--quote", "ship it", "--confirm", rel1Conf);

    // Pending should now NOT have a release item
    pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    expect(pending.items.some((i) => i.kind === "release")).toBe(false);

    // Rebuilt run: engineer claims attempt 2
    const n2 = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
    expect(n2.run_id).toBe("p1.t1-a2");
    const artDir2 = join(ctx.root, ".factory", "artifacts", n2.run_id);
    mkdirSync(artDir2, { recursive: true });
    writeFileSync(join(artDir2, "pr.json"), JSON.stringify({ number: 51, branch: "efk/h2", head_sha: SHA_B }));
    writeFileSync(join(ctx.root, ".factory", "runs", n2.run_id, "result.json"), JSON.stringify({
      summary: "done2",
      artifacts: [`.factory/artifacts/${n2.run_id}/pr.json`],
      responses: [{ id: "CONFLICT:main", action: "FIX", note: "rebased onto main" }],
    }));
    await cli(ctx, "submit", n2.run_id);
    await cli(ctx, "verify", n2.run_id, "--verdict", vPath);

    // After verify passes, it appears again in efk pending as a release needing approval
    pending = JSON.parse((await cli(ctx, "pending", "--json")).out) as { items: { kind: string; id: string }[] };
    const releaseItem = pending.items.find((i) => i.kind === "release" && i.id === n2.run_id);
    expect(releaseItem).toBeDefined();
    expect(releaseItem?.id).toBe(n2.run_id);
  });

  test("AC-5: factory/release.ts exits 12 and logs CONFLICT when a fake gh reports mergeable CONFLICTING, and proceeds to merge when it reports MERGEABLE", () => {
    // Subcase 1: CONFLICTING -> exits 12, logs CONFLICT, does not merge
    {
      const shim = fakeGh({ mergeable: "CONFLICTING" });
      const root = tmp("efk-relconf-");
      const artDir = join(root, ".factory", "artifacts", "r1");
      const runDir = join(root, ".factory", "runs", "r1");
      mkdirSync(artDir, { recursive: true });
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 99, branch: "feat", head_sha: SHA_A }));
      writeFileSync(join(runDir, "verified-head.json"), JSON.stringify({ head_sha: SHA_A }));

      const r = sh(["bun", RELEASE_SCRIPT], root, shim.env({ EFK_RUN_ID: "r1" }));
      expect(r.exitCode).toBe(12);

      const logPath = join(runDir, "release.log");
      const releaseLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      expect(releaseLog).toContain(`CONFLICT pr=99 head=${SHA_A}`);

      const callsLog = existsSync(shim.log) ? readFileSync(shim.log, "utf8") : "";
      expect(callsLog).not.toContain("pr merge");
    }

    // Subcase 2: MERGEABLE -> proceeds to merge, exits 0, logs MERGED
    {
      const shim = fakeGh({ mergeable: "MERGEABLE" });
      const root = tmp("efk-relmerge-");
      const artDir = join(root, ".factory", "artifacts", "r2");
      const runDir = join(root, ".factory", "runs", "r2");
      mkdirSync(artDir, { recursive: true });
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 100, branch: "feat", head_sha: SHA_A }));
      writeFileSync(join(runDir, "verified-head.json"), JSON.stringify({ head_sha: SHA_A }));

      const r = sh(["bun", RELEASE_SCRIPT], root, shim.env({ EFK_RUN_ID: "r2" }));
      expect(r.exitCode).toBe(0);

      const logPath = join(runDir, "release.log");
      const releaseLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      expect(releaseLog).toContain(`MERGED pr=100 verified_head=${SHA_A}`);

      const callsLog = existsSync(shim.log) ? readFileSync(shim.log, "utf8") : "";
      expect(callsLog).toContain(`pr merge 100 --squash --delete-branch --match-head-commit ${SHA_A}`);
    }
  });

  test("AC-6: docs/reference.md and .factory/config/factory.yaml list exit code 12", () => {
    const draftText = readFileSync(join(REPO, ".factory", "config", "factory.yaml"), "utf8");
    const refText = readFileSync(join(REPO, "docs", "reference.md"), "utf8");

    // .factory/config/factory.yaml lists exit code 12
    expect(draftText).toContain("`12` = conflicts with base; rebuild");
    // docs/reference.md lists exit code 12
    expect(refText).toContain("`12` = conflicts with base");
  });
});
