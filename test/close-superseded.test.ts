import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "factory", "close-superseded.ts");
const RELEASE = join(REPO, "factory", "release.ts");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) =>
  Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

describe("close-superseded", () => {
  test("AC-1: With a fixture board (task current run a3) and pr.json files for a1, a2, a3 and a fake gh on PATH reporting all OPEN with matching branches, close-superseded closes the a1 and a2 PRs with a comment naming the a3 PR and leaves the a3 PR open", () => {
    const root = tmp("efk-cs-ac1-");
    const factory = join(root, ".factory");
    const artifacts = join(factory, "artifacts");
    mkdirSync(artifacts, { recursive: true });

    // board with task t1 whose current run_id is t1-a3
    writeFileSync(
      join(factory, "board.json"),
      JSON.stringify({
        state_version: 1,
        tasks: {
          t1: { task_id: "t1", run_id: "t1-a3" },
        },
      }),
    );

    // pr.json files for a1, a2, a3
    for (const [run, prNum, branch] of [
      ["t1-a1", 101, "efk/t1-a1"],
      ["t1-a2", 102, "efk/t1-a2"],
      ["t1-a3", 103, "efk/t1-a3"],
    ] as const) {
      const artDir = join(artifacts, run);
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: prNum, branch, head_sha: "a".repeat(40) }));
    }

    // fake gh tracking calls and answering view calls
    const logFile = join(root, "gh-calls.log");
    const fakeGhDir = tmp("fake-gh-");
    writeFileSync(
      join(fakeGhDir, "gh"),
      `#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "pr view")
    pr="$3"
    case "$pr" in
      101) printf '{"state":"OPEN","headRefName":"efk/t1-a1"}\\n' ;;
      102) printf '{"state":"OPEN","headRefName":"efk/t1-a2"}\\n' ;;
      103) printf '{"state":"OPEN","headRefName":"efk/t1-a3"}\\n' ;;
      *) printf '{"state":"UNKNOWN","headRefName":"unknown"}\\n' ;;
    esac
    ;;
  "pr close")
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
exit 0
`,
    );
    chmodSync(join(fakeGhDir, "gh"), 0o755);

    const r = sh(["bun", SCRIPT], root, { PATH: `${fakeGhDir}:${process.env.PATH ?? ""}` });
    expect(r.exitCode).toBe(0);

    const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    // Should have viewed candidates 101 and 102
    expect(calls).toContain("pr view 101 --json state,headRefName");
    expect(calls).toContain("pr view 102 --json state,headRefName");
    // Should NOT view keep PR 103 as candidate
    expect(calls).not.toContain("pr view 103");
    // Should close 101 and 102 with comments naming #103
    expect(calls).toContain('pr close 101 --comment Superseded by #103 (t1). Closed automatically by efk; not merged.');
    expect(calls).toContain('pr close 102 --comment Superseded by #103 (t1). Closed automatically by efk; not merged.');
    // Keep PR 103 must never be closed
    expect(calls).not.toContain("pr close 103");
  });

  test("AC-2: A candidate whose gh headRefName differs from its pr.json branch, or whose state is MERGED or CLOSED, is not closed", () => {
    const root = tmp("efk-cs-ac2-");
    const factory = join(root, ".factory");
    const artifacts = join(factory, "artifacts");
    mkdirSync(artifacts, { recursive: true });

    writeFileSync(
      join(factory, "board.json"),
      JSON.stringify({
        state_version: 1,
        tasks: {
          t1: { task_id: "t1", run_id: "t1-a4" },
        },
      }),
    );

    // candidates:
    // a1: branch mismatch (pr.json says efk/t1-a1, gh returns other-branch)
    // a2: MERGED
    // a3: CLOSED
    // a4: current (keep PR 104)
    for (const [run, prNum, branch] of [
      ["t1-a1", 101, "efk/t1-a1"],
      ["t1-a2", 102, "efk/t1-a2"],
      ["t1-a3", 103, "efk/t1-a3"],
      ["t1-a4", 104, "efk/t1-a4"],
    ] as const) {
      const artDir = join(artifacts, run);
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: prNum, branch, head_sha: "a".repeat(40) }));
    }

    const logFile = join(root, "gh-calls.log");
    const fakeGhDir = tmp("fake-gh-");
    writeFileSync(
      join(fakeGhDir, "gh"),
      `#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "pr view")
    pr="$3"
    case "$pr" in
      101) printf '{"state":"OPEN","headRefName":"mismatched-branch"}\\n' ;;
      102) printf '{"state":"MERGED","headRefName":"efk/t1-a2"}\\n' ;;
      103) printf '{"state":"CLOSED","headRefName":"efk/t1-a3"}\\n' ;;
      104) printf '{"state":"OPEN","headRefName":"efk/t1-a4"}\\n' ;;
      *) printf '{"state":"UNKNOWN","headRefName":"unknown"}\\n' ;;
    esac
    ;;
  "pr close")
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
exit 0
`,
    );
    chmodSync(join(fakeGhDir, "gh"), 0o755);

    const r = sh(["bun", SCRIPT], root, { PATH: `${fakeGhDir}:${process.env.PATH ?? ""}` });
    expect(r.exitCode).toBe(0);

    const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    // Zero pr close calls
    expect(calls).not.toContain("pr close");
  });

  test("AC-3: --dry-run prints {task, pr, keep, action} lines and the fake gh records no `pr close` call", () => {
    const root = tmp("efk-cs-ac3-");
    const factory = join(root, ".factory");
    const artifacts = join(factory, "artifacts");
    mkdirSync(artifacts, { recursive: true });

    writeFileSync(
      join(factory, "board.json"),
      JSON.stringify({
        state_version: 1,
        tasks: {
          t1: { task_id: "t1", run_id: "t1-a2" },
        },
      }),
    );

    for (const [run, prNum, branch] of [
      ["t1-a1", 101, "efk/t1-a1"],
      ["t1-a2", 102, "efk/t1-a2"],
    ] as const) {
      const artDir = join(artifacts, run);
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: prNum, branch, head_sha: "a".repeat(40) }));
    }

    const logFile = join(root, "gh-calls.log");
    const fakeGhDir = tmp("fake-gh-");
    writeFileSync(
      join(fakeGhDir, "gh"),
      `#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "pr view")
    pr="$3"
    case "$pr" in
      101) printf '{"state":"OPEN","headRefName":"efk/t1-a1"}\\n' ;;
      102) printf '{"state":"OPEN","headRefName":"efk/t1-a2"}\\n' ;;
    esac
    ;;
  "pr close")
    exit 0
    ;;
esac
exit 0
`,
    );
    chmodSync(join(fakeGhDir, "gh"), 0o755);

    const r = sh(["bun", SCRIPT, "--dry-run"], root, { PATH: `${fakeGhDir}:${process.env.PATH ?? ""}` });
    expect(r.exitCode).toBe(0);

    const stdout = r.stdout.toString().trim();
    const lines = stdout.split("\n").filter((l) => l.trim().startsWith("{"));
    expect(lines.length).toBeGreaterThan(0);
    const firstLine = lines[0] ?? "";
    const parsed = JSON.parse(firstLine) as { task: string; pr: number; keep: number; action: string };
    expect(parsed).toEqual({
      task: "t1",
      pr: 101,
      keep: 102,
      action: "close",
    });

    const calls = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    expect(calls).not.toContain("pr close");
  });

  test("AC-4: Missing gh prints GH_UNAVAILABLE and exits 0", () => {
    const root = tmp("efk-cs-ac4-");
    const binDir = tmp("bin-with-bun-only-");
    const bunPath = process.execPath;
    symlinkSync(bunPath, join(binDir, "bun"));
    const r = Bun.spawnSync([bunPath, SCRIPT], {
      cwd: root,
      env: { PATH: binDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    const stdout = r.stdout.toString().trim();
    expect(stdout).toContain("GH_UNAVAILABLE");
  });

  // measured p95 3880ms x3
  test("AC-5: release.ts runs close-superseded for EFK_TASK_ID after MERGED and after ALREADY_MERGED, appends its output to release.log, and keeps the exit code (0 or 10) even when cleanup fails", () => {
    const SHA_A = "a".repeat(40);

    // Helper to simulate gh shim with pr view and pr merge
    function testReleaseScenario(initialState: "OPEN" | "MERGED", failCleanup: boolean) {
      const root = tmp("efk-rel-cs-");
      const factory = join(root, ".factory");
      const artDir = join(factory, "artifacts", "t1-a2");
      const runDir = join(factory, "runs", "t1-a2");
      mkdirSync(artDir, { recursive: true });
      mkdirSync(runDir, { recursive: true });

      // Link factory/close-superseded.ts into the tmp root so release.ts finds it at factory/close-superseded.ts
      mkdirSync(join(root, "factory"), { recursive: true });
      if (failCleanup) {
        // Failing close-superseded script that crashes or throws
        writeFileSync(join(root, "factory", "close-superseded.ts"), `console.error("Cleanup boom"); process.exit(1);\n`);
      } else {
        // Working close-superseded script that prints output
        writeFileSync(
          join(root, "factory", "close-superseded.ts"),
          `console.log("Closed PR #101 (t1)");\n`,
        );
      }

      writeFileSync(join(artDir, "pr.json"), JSON.stringify({ number: 102, branch: "efk/t1-a2", head_sha: SHA_A }));
      writeFileSync(join(runDir, "verified-head.json"), JSON.stringify({ head_sha: SHA_A }));

      const logFile = join(root, "gh-calls.log");
      const fakeGhDir = tmp("fake-gh-");
      writeFileSync(
        join(fakeGhDir, "gh"),
        `#!/bin/sh
echo "$*" >> "${logFile}"
case "$1 $2" in
  "pr view")
    state="${initialState}"; [ -f "${fakeGhDir}/merged" ] && state=MERGED
    printf '{"headRefOid":"${SHA_A}","headRefName":"efk/t1-a2","baseRefName":"main","state":"%s","mergeCommit":{"oid":"m1"},"mergeable":"MERGEABLE"}\\n' "$state"
    ;;
  "pr merge")
    touch "${fakeGhDir}/merged"
    ;;
esac
exit 0
`,
      );
      chmodSync(join(fakeGhDir, "gh"), 0o755);

      const r = sh(["bun", RELEASE], root, {
        PATH: `${fakeGhDir}:${process.env.PATH ?? ""}`,
        EFK_RUN_ID: "t1-a2",
        EFK_TASK_ID: "t1",
      });

      const releaseLog = existsSync(join(runDir, "release.log")) ? readFileSync(join(runDir, "release.log"), "utf8") : "";
      return { code: r.exitCode, releaseLog };
    }

    // 1. After MERGED (exit 0), success cleanup
    const rMergedSuccess = testReleaseScenario("OPEN", false);
    expect(rMergedSuccess.code).toBe(0);
    expect(rMergedSuccess.releaseLog).toContain("MERGED");
    expect(rMergedSuccess.releaseLog).toContain("CLOSE_SUPERSEDED Closed PR #101 (t1)");

    // 2. After MERGED (exit 0), failing cleanup -> exit code still 0
    const rMergedFail = testReleaseScenario("OPEN", true);
    expect(rMergedFail.code).toBe(0);
    expect(rMergedFail.releaseLog).toContain("MERGED");
    expect(rMergedFail.releaseLog).toContain("CLOSE_SUPERSEDED");

    // 3. After ALREADY_MERGED (exit 10), success cleanup
    const rAlreadyMergedSuccess = testReleaseScenario("MERGED", false);
    expect(rAlreadyMergedSuccess.code).toBe(10);
    expect(rAlreadyMergedSuccess.releaseLog).toContain("ALREADY_MERGED");
    expect(rAlreadyMergedSuccess.releaseLog).toContain("CLOSE_SUPERSEDED Closed PR #101 (t1)");

    // 4. After ALREADY_MERGED (exit 10), failing cleanup -> exit code still 10
    const rAlreadyMergedFail = testReleaseScenario("MERGED", true);
    expect(rAlreadyMergedFail.code).toBe(10);
    expect(rAlreadyMergedFail.releaseLog).toContain("ALREADY_MERGED");
    expect(rAlreadyMergedFail.releaseLog).toContain("CLOSE_SUPERSEDED");
  }, 12000);

  test("AC-6: docs/dogfood.md describes automatic closing and the dry-run command; shown by file:line", () => {
    const docPath = join(REPO, "docs", "dogfood.md");
    const content = readFileSync(docPath, "utf8");
    const lines = content.split("\n");
    let foundLine = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.includes("close-superseded.ts") && line.includes("--dry-run")) {
        foundLine = i + 1;
        break;
      }
    }
    expect(foundLine).toBeGreaterThan(0);
    expect(content).toContain("automatically close");
  });
});
