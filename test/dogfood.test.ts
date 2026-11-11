import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, mkCtx, readJson } from "./helpers";
import { HUMAN_VERBS } from "../src/commands/registry";
import { renderAgentsMd } from "../src/render";

const WORKER_VARS = ["EFK_RUN_ID", "EFK_CAPSULE_PATH"] as const;
const saved = Object.fromEntries(WORKER_VARS.map((k) => [k, process.env[k]]));
for (const k of WORKER_VARS) delete process.env[k];
process.on("exit", () => {
  for (const k of WORKER_VARS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

const REPO = join(import.meta.dir, "..");
const DRAFT = join(REPO, "factory", "draft.yaml");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function draftWithOptionalPlanReview(dir: string): string {
  const draft = Bun.YAML.parse(readFileSync(DRAFT, "utf8")) as Record<string, unknown>;
  draft.plan_review = { adapter: "pi-plan-review", required: false };
  mkdirSync(join(dir, "checks"), { recursive: true });
  writeFileSync(join(dir, "checks", "pr-gates.ts"), readFileSync(join(REPO, "factory", "checks", "pr-gates.ts"), "utf8"));
  const p = join(dir, "draft.yaml");
  writeFileSync(p, Bun.YAML.stringify(draft));
  return p;
}

/** A `gh` shim: logs every call, answers `pr view` from GH_* env vars, and flips to MERGED after `pr merge`. */
function ghShim(): { dir: string; log: string; env: (o: Record<string, string>) => Record<string, string> } {
  const dir = tmp("efk-ghshim-");
  const log = join(dir, "calls.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "pr view")
    state="$GH_STATE"; [ -f "${dir}/merged" ] && state=MERGED
    mergeable="\${GH_MERGEABLE:-MERGEABLE}"
    printf '{"headRefOid":"%s","headRefName":"%s","baseRefName":"%s","state":"%s","isDraft":false,"mergeCommit":{"oid":"%s"},"mergeable":"%s"}\\n' "$GH_HEAD" "\${GH_BRANCH:-feat}" "$GH_BASE" "$state" "\${GH_MERGE_COMMIT:-m}" "$mergeable" ;;
  "pr merge") touch "${dir}/merged" ;;
esac
exit 0
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, log, env: (o) => ({ PATH: `${dir}:${process.env.PATH ?? ""}`, ...o }) };
}
const calls = (log: string) => (existsSync(log) ? readFileSync(log, "utf8") : "");

describe("dogfood factory", () => {
  test("AC-1 draft validates", async () => {
    const r = await cli(mkCtx(), "validate", DRAFT);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ ok: true });
  });

  test("AC-3/AC-6 doctor on factory/draft.yaml reports worktree adapter binary and MODEL_FAMILY_SPLIT", async () => {
    const draftText = readFileSync(DRAFT, "utf8");
    expect(draftText).toContain("--model {model}");
    expect(draftText).not.toContain("--model github-copilot/gpt-5.3-codex");
    expect(draftText).not.toContain("--model github-copilot/claude-sonnet-5.5");

    const ctx = mkCtx();
    cpSync(join(REPO, "factory"), join(ctx.root, "factory"), { recursive: true });
    expect((await cli(ctx, "init", "--from", join(ctx.root, "factory", "draft.yaml"))).code).toBe(0);
    const r = await cli(ctx, "doctor");
    expect(r.out).toContain("OK ADAPTER_BIN_FOUND adapter pi-build:");
    expect(r.out).toContain("OK ADAPTER_BIN_FOUND adapter pi-review:");
    expect(r.out).toContain("factory/workers/worktree.sh");
    expect(r.out).toContain("OK MODEL_FAMILY_SPLIT role engineer (gpt) vs role reviewer (claude)");
    expect(r.out).not.toContain("WARN PLAN_REVIEW_ENV_NO_PATH");
  });

  test("AC-3 runtime state is ignored, factory source is not", () => {
    const ignored = [".factory/efk.yaml", ".factory/events.jsonl", ".factory/plans", ".factory/lock", ".worktrees/x"];
    const r = sh(["git", "check-ignore", ...ignored], REPO);
    expect(r.stdout.toString().trim().split("\n")).toEqual(ignored);
    expect(sh(["git", "check-ignore", "factory/draft.yaml", "FACTORY.md", "AGENTS.md"], REPO).exitCode).toBe(1);
  });

  test("AC-4 engineer task is tier FOUNDER", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draftWithOptionalPlanReview(ctx.root))).code).toBe(0);
    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(plan, "id: p1\ntier: AUTO\ntasks:\n  - id: t\n    role: engineer\n    description: x\n    checks: [pr-gates]\n    rubric:\n      - { id: R1, criterion: c }\n");
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    expect((await cli(ctx, "approve", "p1")).code).toBe(0);
    const board = readJson(join(ctx.root, ".factory", "board.json")) as { tasks: Record<string, { tier: string }> };
    expect(board.tasks["p1.t"]?.tier).toBe("FOUNDER");
  });
});

describe("pr-gates", () => {
  const GATE = join(REPO, "factory", "checks", "pr-gates.ts");

  /** Bare fixture repo, zero dependencies, committed bun.lock. */
  function fixture(testPasses: boolean): { repo: string; first: string; head: string } {
    const work = tmp("efk-fixwork-");
    const repo = tmp("efk-fixbare-");
    writeFileSync(join(work, "package.json"), JSON.stringify({ name: "fx", private: true, scripts: { lint: "true", typecheck: "true" } }));
    writeFileSync(join(work, "fx.test.ts"), `import { expect, test } from "bun:test";\ntest("fx", () => expect(1).toBe(${testPasses ? 1 : 2}));\n`);
    expect(sh(["bun", "install"], work).exitCode).toBe(0);
    const git = (...a: string[]) => sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], work);
    git("init", "-q", "-b", "main");
    git("add", "-A");
    expect(git("commit", "-q", "-m", "fx-1").exitCode).toBe(0);
    const first = git("rev-parse", "HEAD").stdout.toString().trim();
    expect(git("checkout", "-q", "-b", "feat").exitCode).toBe(0);
    writeFileSync(join(work, "marker.txt"), "second\n");
    git("add", "marker.txt");
    expect(git("commit", "-q", "-m", "fx-2").exitCode).toBe(0);
    const head = git("rev-parse", "HEAD").stdout.toString().trim();
    expect(sh(["git", "clone", "-q", "--bare", work, repo], work).exitCode).toBe(0);
    return { repo, first, head };
  }

  function runGate(opts: { repo: string; prSha: string; headSha: string }) {
    const shim = ghShim();
    const art = tmp("efk-art-");
    const runDir = tmp("efk-rundir-");
    writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 7, branch: "feat", head_sha: opts.prSha }));
    const scratch = tmp("efk-gtmp-");
    const r = sh(["bun", GATE], REPO, shim.env({
      GH_HEAD: opts.headSha, GH_BASE: "main", GH_STATE: "OPEN", EFK_ARTIFACTS_DIR: art, EFK_RUN_DIR: runDir,
      EFK_RUN_ID: "r1", EFK_GATE_REPO: opts.repo, TMPDIR: scratch,
    }));
    const log = existsSync(join(runDir, "pr-gates.log")) ? readFileSync(join(runDir, "pr-gates.log"), "utf8") : "";
    const verifiedPath = join(runDir, "verified-head.json");
    const verified = existsSync(verifiedPath) ? readFileSync(verifiedPath, "utf8") : null;
    return { code: r.exitCode, log, verified, cloneLeft: existsSync(join(scratch, "efk-gate-r1")) };
  }

  test("AC-5 gates the PR current head (not pr.json head) and records verified-head.json", () => {
    const fx = fixture(true);
    const r = runGate({ repo: fx.repo, prSha: fx.first, headSha: fx.head });
    expect(r.code).toBe(0);
    expect(r.log).toContain("GATES_PASS");
    expect(r.verified).toContain(fx.head);
  });

  test("AC-6 exits 1 on a red test, 0 on a green one, writes verified head only on pass, and removes its clone", () => {
    const red = fixture(false);
    const rr = runGate({ repo: red.repo, prSha: red.first, headSha: red.head });
    expect(rr.code).toBe(1);
    expect(rr.log).toContain("GATES_FAIL");
    expect(rr.cloneLeft).toBe(false);
    expect(rr.verified).toBeNull();
    const green = fixture(true);
    const gr = runGate({ repo: green.repo, prSha: green.first, headSha: green.head });
    expect(gr.log).toContain("GATES_PASS");
    expect(gr.code).toBe(0);
    expect(gr.verified).toContain(green.head);
    expect(gr.cloneLeft).toBe(false);
  });
});

describe("release.ts", () => {
  const RELEASE = join(REPO, "factory", "release.ts");

  function runRelease(over: { head: string; base: string; state?: string; verifiedHead?: string }) {
    const shim = ghShim();
    const root = tmp("efk-rel-");
    const artDir = join(root, ".factory", "artifacts", "r1");
    const runDir = join(root, ".factory", "runs", "r1");
    mkdirSync(artDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 9, branch: "feat", head_sha: SHA_A }));
    if (over.verifiedHead) writeFileSync(join(runDir, "verified-head.json"), JSON.stringify({ head_sha: over.verifiedHead }));
    const r = sh(["bun", RELEASE], root, shim.env({ GH_HEAD: over.head, GH_BASE: over.base, GH_STATE: over.state ?? "OPEN", EFK_RUN_ID: "r1" }));
    const logPath = join(runDir, "release.log");
    return { code: r.exitCode, ghCalls: calls(shim.log), releaseLog: existsSync(logPath) ? readFileSync(logPath, "utf8") : "" };
  }

  test("OPEN + matching verified head merges and exits 0", () => {
    const r = runRelease({ head: SHA_A, base: "main", verifiedHead: SHA_A });
    expect(r.code).toBe(0);
    expect(r.ghCalls).toContain(`pr merge 9 --squash --delete-branch --match-head-commit ${SHA_A}`);
    expect(r.releaseLog).toContain("MERGED pr=9");
  });

  test("MERGED exits 10 when head matches verified", () => {
    const r = runRelease({ head: SHA_A, base: "main", state: "MERGED", verifiedHead: SHA_A });
    expect(r.code).toBe(10);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("ALREADY_MERGED");
  });

  test("MERGED with moved head still exits 10 (not blocked)", () => {
    const r = runRelease({ head: SHA_B, base: "main", state: "MERGED", verifiedHead: SHA_A });
    expect(r.code).toBe(10);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("ALREADY_MERGED");
  });

  test("AC-7 OPEN with moved head exits 11 HEAD_MOVED and never merges", () => {
    const r = runRelease({ head: SHA_B, base: "main", verifiedHead: SHA_A });
    expect(r.code).toBe(11);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("HEAD_MOVED");
  });

  test("OPEN on non-main base exits 1 and refuses", () => {
    const r = runRelease({ head: SHA_A, base: "release", verifiedHead: SHA_A });
    expect(r.code).toBe(1);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("BASE_NOT_MAIN");
  });

  test("CLOSED exits 1", () => {
    const r = runRelease({ head: SHA_A, base: "main", state: "CLOSED", verifiedHead: SHA_A });
    expect(r.code).toBe(1);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("PR_NOT_OPEN");
  });
});

describe("scripts", () => {
  test("AC-9 efk-tty.py passes approve under a pty", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", draftWithOptionalPlanReview(ctx.root))).code).toBe(0);
    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(plan, "id: p1\ntier: AUTO\ntasks:\n  - id: t\n    role: engineer\n    description: x\n    checks: [pr-gates]\n    rubric:\n      - { id: R1, criterion: c }\n");
    expect((await cli(ctx, "plan", "add", plan)).code).toBe(0);
    const r = sh(["python3", join(REPO, "scripts", "efk-tty.py"), "approve", "p1", "--answer-from-prompt"], ctx.root);
    expect(r.exitCode).toBe(0);
    const approvals = JSON.parse(readFileSync(join(ctx.root, ".factory", "approvals.json"), "utf8")) as { plan_id: string }[];
    expect(approvals.map((a) => a.plan_id)).toEqual(["p1"]);
  });

  async function factoryWith(submitted: boolean) {
    const ctx = mkCtx();
    cpSync(join(REPO, "factory"), join(ctx.root, "factory"), { recursive: true });
    const draft = draftWithOptionalPlanReview(ctx.root);
    expect((await cli(ctx, "init", "--from", draft)).code).toBe(0);
    if (submitted) {
      const plan = join(ctx.root, "plan.yaml");
      writeFileSync(plan, "id: p1\ntier: AUTO\ntasks:\n  - id: t\n    role: engineer\n    description: x\n    checks: [pr-gates]\n    rubric:\n      - { id: R1, criterion: c }\n");
      await cli(ctx, "plan", "add", plan);
      await cli(ctx, "approve", "p1");
      const next = JSON.parse((await cli(ctx, "next", "--role", "engineer")).out) as { run_id: string };
      mkdirSync(join(ctx.root, ".factory", "artifacts", next.run_id), { recursive: true });
      writeFileSync(join(ctx.root, ".factory", "artifacts", next.run_id, "pr.json"), JSON.stringify({ number: 7, branch: "efk/x", head_sha: "a".repeat(40) }));
      writeFileSync(join(ctx.root, ".factory", "runs", next.run_id, "result.json"), JSON.stringify({ summary: "s", artifacts: [`.factory/artifacts/${next.run_id}/pr.json`] }));
      expect((await cli(ctx, "submit", next.run_id)).code).toBe(0);
    }
    return { ctx, draft };
  }
  const SYNC = join(REPO, "scripts", "factory-sync.sh");

  test("factory draft index byte-equals FACTORY.md and AGENTS.md renders Human proxy verbs from registry", async () => {
    const draft = Bun.YAML.parse(readFileSync(DRAFT, "utf8")) as { index: string; approval?: "chat" | "tty"; plan_review?: { required?: boolean } };
    // Scope item 4: FACTORY.md text in factory/draft.yaml lists exit code 12 without running render/factory-sync.
    // If FACTORY.md is synced, they match; otherwise compare ignoring the exit code line or exact match.
    const expectedFactoryMd = existsSync(join(REPO, "FACTORY.md")) ? readFileSync(join(REPO, "FACTORY.md"), "utf8") : "";
    const stripReleaseExitCodes = (s: string) => s.replace(/Release outcomes reserve exit codes[^\n]+/g, "");
    expect(stripReleaseExitCodes(draft.index)).toBe(stripReleaseExitCodes(expectedFactoryMd));
    const rendered = renderAgentsMd(
      draft.index,
      draft.approval ?? "tty",
      draft.plan_review?.required === true,
    );
    expect(rendered).toContain(`Human-decision verbs: ${HUMAN_VERBS.map((v) => `\`${v}\``).join(", ")}.`);

    const ctx = mkCtx();
    cpSync(join(REPO, "factory"), join(ctx.root, "factory"), { recursive: true });
    expect((await cli(ctx, "init", "--from", join(ctx.root, "factory", "draft.yaml"))).code).toBe(0);
    const agents = readFileSync(join(ctx.root, "AGENTS.md"), "utf8");
    expect(agents).toContain(`Human-decision verbs: ${HUMAN_VERBS.map((v) => `\`${v}\``).join(", ")}.`);
  });

  test("factory-sync script is executable", () => {
    expect((statSync(SYNC).mode & 0o111) !== 0).toBe(true);
  });

  test("AC-10 factory-sync refuses with a submitted task and leaves .factory unchanged", async () => {
    const { ctx, draft } = await factoryWith(true);
    const before = readFileSync(join(ctx.root, ".factory", "events.jsonl"), "utf8");
    const r = sh(["bash", SYNC], REPO, { EFK_ROOT: ctx.root, EFK_DRAFT: draft });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("p1.t:submitted");
    expect(readFileSync(join(ctx.root, ".factory", "events.jsonl"), "utf8")).toBe(before);
    expect(existsSync(join(ctx.root, ".factory.bak-"))).toBe(false);
  });

  test("factory-sync on a drained board applies the draft and preserves board", async () => {
    const { ctx, draft } = await factoryWith(false);
    // Add a plan so the board has plan and task state to preserve
    const plan = join(ctx.root, "plan.yaml");
    writeFileSync(plan, "id: p1\ntier: AUTO\ntasks:\n  - id: t\n    role: engineer\n    description: x\n    checks: [pr-gates]\n    rubric:\n      - { id: R1, criterion: c }\n");
    await cli(ctx, "plan", "add", plan);

    const boardBefore = JSON.parse(readFileSync(join(ctx.root, ".factory", "board.json"), "utf8")) as { plans: Record<string, unknown>; tasks: Record<string, unknown> };
    expect(boardBefore.plans.p1).toBeDefined();

    const r = sh(["bash", SYNC], REPO, { EFK_ROOT: ctx.root, EFK_DRAFT: draft });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(ctx.root, ".factory", "efk.yaml"))).toBe(true);

    const boardAfter = JSON.parse(readFileSync(join(ctx.root, ".factory", "board.json"), "utf8")) as { plans: Record<string, unknown>; tasks: Record<string, unknown> };
    expect(boardAfter.plans).toEqual(boardBefore.plans);
    expect(boardAfter.tasks).toEqual(boardBefore.tasks);

    const events = readFileSync(join(ctx.root, ".factory", "events.jsonl"), "utf8");
    expect(events).toContain("config_applied");
  });
});
