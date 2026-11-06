import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "factory", "workers", "worktree.sh");

const sh = (args: string[], cwd: string, env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(args, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], cwd);
  expect(r.code).toBe(0);
  return r.out;
};

/** A clone whose origin has main and a branch `x` with an extra commit. */
function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "efk-wt-")));
  const origin = join(base, "origin.git");
  const root = join(base, "root");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, root);
  writeFileSync(join(root, "a.txt"), "a");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "checkout", "-q", "-b", "x");
  writeFileSync(join(root, "b.txt"), "b");
  git(root, "add", ".");
  git(root, "commit", "-qm", "x");
  git(root, "push", "-q", "origin", "x");
  git(root, "checkout", "-q", "main");
  const artifacts = join(base, "artifacts");
  mkdirSync(artifacts);
  const log = join(base, "log.txt");
  const stub = join(base, "stub.sh");
  writeFileSync(stub, `#!/bin/sh\n{ pwd; git rev-parse --abbrev-ref HEAD; git rev-parse HEAD; } > "${log}"\nexit "\${STUB_EXIT:-0}"\n`);
  chmodSync(stub, 0o755);
  return { base, root, artifacts, log, stub };
}
const run = (f: ReturnType<typeof fixture>, mode: string, stubExit = 0) =>
  sh([SCRIPT, mode, f.root, join(f.base, "run"), f.artifacts, "--", f.stub], f.root, { EFK_RUN_ID: "r1", STUB_EXIT: String(stubExit) });

describe("worktree worker", () => {
  test("AC-1 build: cwd is .worktrees/<run> on branch efk/run-<run>", () => {
    const f = fixture();
    expect(run(f, "build").code).toBe(0);
    const [cwd, branch] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(cwd).toBe(join(f.root, ".worktrees", "r1"));
    expect(branch).toBe("efk/run-r1");
  });
  test("AC-2 review: HEAD equals origin/<branch from pr.json>", () => {
    const f = fixture();
    writeFileSync(join(f.artifacts, "pr.json"), JSON.stringify({ number: 1, branch: "x", head_sha: "0".repeat(40) }));
    expect(run(f, "review").code).toBe(0);
    const [cwd, , head] = readFileSync(f.log, "utf8").trim().split("\n");
    expect(cwd).toBe(join(f.root, ".worktrees", "r1"));
    expect(head).toBe(git(f.root, "rev-parse", "origin/x"));
  });
  test("review without a pr.json branch fails and leaves no worktree", () => {
    const f = fixture();
    expect(run(f, "review").code).toBe(1);
    expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
  });
  test("AC-3 cleanup and AC-4 exit code, for exit 0, 1 and 7", () => {
    for (const code of [0, 1, 7]) {
      const f = fixture();
      expect(run(f, "build", code).code).toBe(code);
      expect(git(f.root, "worktree", "list")).not.toContain(".worktrees/r1");
    }
  });
});

describe("pi adapters (AC-5, AC-6)", () => {
  const d = Bun.YAML.parse(readFileSync(join(REPO, "factory", "draft.yaml"), "utf8")) as {
    roles: { id: string; adapter?: string; env_allow?: string[] }[];
    adapters: Record<string, { mode: string; worker_cmd: string }>;
  };
  const role = (id: string) => d.roles.find((r) => r.id === id);
  const model = (adapter: string) => /--model (\S+)/.exec(d.adapters[adapter]?.worker_cmd ?? "")?.[1] ?? "";
  const family = (m: string) => (m.split("/")[1] ?? "").split("-")[0];

  test("AC-5 engineer -> pi-build, reviewer -> pi-review; efk validate ok", () => {
    expect(role("engineer")?.adapter).toBe("pi-build");
    expect(role("reviewer")?.adapter).toBe("pi-review");
    expect(role("engineer")?.env_allow).toEqual(["PATH", "HOME", "USER", "GH_TOKEN"]);
    expect(role("reviewer")?.env_allow).toEqual(["PATH", "HOME", "USER", "GH_TOKEN"]);
    expect(sh(["bun", join(REPO, "src", "cli.ts"), "validate", join(REPO, "factory", "draft.yaml")], REPO).code).toBe(0);
  });
  test("AC-6 builder and reviewer models are different families", () => {
    expect(family(model("pi-build"))).toBe("gpt");
    expect(family(model("pi-review"))).toBe("claude");
  });
});
