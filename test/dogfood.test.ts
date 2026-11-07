import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, mkCtx, readJson } from "./helpers";

const REPO = join(import.meta.dir, "..");
const DRAFT = join(REPO, "factory", "draft.yaml");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** A `gh` shim: logs every call, answers `pr view` from GH_HEAD/GH_BASE/GH_STATE, and flips to MERGED after `pr merge`. */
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
    printf '{"headRefOid":"%s","headRefName":"%s","baseRefName":"%s","state":"%s","isDraft":false}\\n' "$GH_HEAD" "\${GH_BRANCH:-feat}" "$GH_BASE" "$state" ;;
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

  test("AC-3 runtime state is ignored, factory source is not", () => {
    const ignored = [".factory/efk.yaml", ".factory/events.jsonl", ".factory/plans", ".factory/lock", ".worktrees/x"];
    const r = sh(["git", "check-ignore", ...ignored], REPO);
    expect(r.stdout.toString().trim().split("\n")).toEqual(ignored);
    expect(sh(["git", "check-ignore", "factory/draft.yaml", "FACTORY.md", "AGENTS.md"], REPO).exitCode).toBe(1);
  });

  test("AC-4 engineer task is tier FOUNDER", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", DRAFT)).code).toBe(0);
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

  /** Bare fixture repo, zero dependencies, committed bun.lock. Returns its path and the branch head. */
  function fixture(testPasses: boolean): { repo: string; sha: string } {
    const work = tmp("efk-fixwork-");
    const repo = tmp("efk-fixbare-");
    writeFileSync(join(work, "package.json"), JSON.stringify({ name: "fx", private: true, scripts: { lint: "true", typecheck: "true" } }));
    writeFileSync(join(work, "fx.test.ts"), `import { expect, test } from "bun:test";\ntest("fx", () => expect(1).toBe(${testPasses ? 1 : 2}));\n`);
    expect(sh(["bun", "install"], work).exitCode).toBe(0);
    const git = (...a: string[]) => sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], work);
    git("init", "-q", "-b", "feat");
    git("add", "-A");
    expect(git("commit", "-q", "-m", "fx").exitCode).toBe(0);
    expect(sh(["git", "clone", "-q", "--bare", work, repo], work).exitCode).toBe(0);
    return { repo, sha: git("rev-parse", "HEAD").stdout.toString().trim() };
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
    return { code: r.exitCode, log, cloneLeft: existsSync(join(scratch, "efk-gate-r1")) };
  }

  test("AC-5 exits 1 when the PR head is not head_sha", () => {
    const fx = fixture(true);
    const r = runGate({ repo: fx.repo, prSha: fx.sha, headSha: SHA_B });
    expect(r.code).toBe(1);
    expect(r.log).toContain("HEAD_SHA_MISMATCH");
  });

  test("AC-6 exits 1 on a red test, 0 on a green one, and removes its clone", () => {
    const red = fixture(false);
    const rr = runGate({ repo: red.repo, prSha: red.sha, headSha: red.sha });
    expect(rr.code).toBe(1);
    expect(rr.log).toContain("GATES_FAIL");
    expect(rr.cloneLeft).toBe(false);
    const green = fixture(true);
    const gr = runGate({ repo: green.repo, prSha: green.sha, headSha: green.sha });
    expect(gr.log).toContain("GATES_PASS");
    expect(gr.code).toBe(0);
    expect(gr.cloneLeft).toBe(false);
  });
});

describe("release.ts", () => {
  const RELEASE = join(REPO, "factory", "release.ts");

  function runRelease(over: { head: string; base: string; state?: string }) {
    const shim = ghShim();
    const root = tmp("efk-rel-");
    const artDir = join(root, ".factory", "artifacts", "r1");
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 9, branch: "feat", head_sha: SHA_A }));
    const r = sh(["bun", RELEASE], root, shim.env({ GH_HEAD: over.head, GH_BASE: over.base, GH_STATE: over.state ?? "OPEN", EFK_RUN_ID: "r1" }));
    const logPath = join(root, ".factory", "runs", "r1", "release.log");
    return { code: r.exitCode, ghCalls: calls(shim.log), releaseLog: existsSync(logPath) ? readFileSync(logPath, "utf8") : "" };
  }

  test("AC-7 refuses on head SHA mismatch and never merges", () => {
    const r = runRelease({ head: SHA_B, base: "main" });
    expect(r.code).toBe(1);
    expect(r.ghCalls).not.toContain("pr merge");
    expect(r.releaseLog).toContain("HEAD_SHA_MISMATCH");
  });

  test("AC-8 refuses a stacked PR (base is not main) and never merges", () => {
    const r = runRelease({ head: SHA_A, base: "efk/parent" });
    expect(r.code).toBe(1);
    expect(r.releaseLog).toContain("BASE_NOT_MAIN");
    expect(r.ghCalls).not.toContain("pr merge");
  });

  test("merges a matching PR on main with --match-head-commit and logs MERGED", () => {
    const r = runRelease({ head: SHA_A, base: "main" });
    expect(r.code).toBe(0);
    expect(r.ghCalls).toContain(`pr merge 9 --squash --delete-branch --match-head-commit ${SHA_A}`);
    expect(r.releaseLog).toContain("MERGED pr=9");
  });
});

describe("scripts", () => {
  test("AC-9 efk-tty.py passes approve under a pty", async () => {
    const ctx = mkCtx();
    expect((await cli(ctx, "init", "--from", DRAFT)).code).toBe(0);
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
    const draft = join(ctx.root, "factory", "draft.yaml");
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

  test("AC-10 factory-sync refuses with a submitted task and leaves .factory unchanged", async () => {
    const { ctx, draft } = await factoryWith(true);
    const before = readFileSync(join(ctx.root, ".factory", "events.jsonl"), "utf8");
    const r = sh(["bash", SYNC], REPO, { EFK_ROOT: ctx.root, EFK_DRAFT: draft });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("p1.t:submitted");
    expect(readFileSync(join(ctx.root, ".factory", "events.jsonl"), "utf8")).toBe(before);
    expect(existsSync(join(ctx.root, ".factory.bak-"))).toBe(false);
  });

  test("factory-sync on a drained board starts a fresh board and keeps the backup", async () => {
    const { ctx, draft } = await factoryWith(false);
    const r = sh(["bash", SYNC], REPO, { EFK_ROOT: ctx.root, EFK_DRAFT: draft });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(ctx.root, ".factory", "efk.yaml"))).toBe(true);
    expect(readFileSync(join(ctx.root, "factory", "history", "index.txt"), "utf8")).toContain(".factory.bak-");
  });
});
