import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "factory", "cancel.ts");
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));

const runScript = (cwd: string, env: Record<string, string>) =>
  Bun.spawnSync([process.execPath, SCRIPT], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

describe("factory/cancel.ts", () => {
  test("AC-10: closes OPEN PRs, skips MERGED/CLOSED, discovers by head, deletes eligible CLOSED branch once", () => {
    const root = tmp("efk-cancel-hook-");
    const artifacts = join(root, ".factory", "artifacts");
    for (const [run, number, branch] of [["a1", 11, "shared"], ["a2", 22, "old"], ["a3", 33, "openb"]] as const) {
      const dir = join(artifacts, run);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pr.json"), JSON.stringify({ number, branch, head_sha: "a".repeat(40) }));
    }

    const calls = join(root, "calls.log");
    const bin = tmp("fake-bin-");
    writeFileSync(join(bin, "gh"), `#!/bin/sh
echo gh:$* >> ${calls}
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ "$6" = "efk/run-a4" ]; then echo '[{"number":44,"headRefName":"efk/run-a4"}]'; else echo '[]'; fi
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  case "$3" in
    11) echo '{"state":"MERGED","headRefName":"shared"}' ;;
    22) echo '{"state":"CLOSED","headRefName":"old"}' ;;
    33) echo '{"state":"OPEN","headRefName":"openb"}' ;;
    44) echo '{"state":"OPEN","headRefName":"efk/run-a4"}' ;;
  esac
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "close" ]; then exit 0; fi
exit 0
`);
    writeFileSync(join(bin, "git"), `#!/bin/sh
echo git:$* >> ${calls}
if [ "$1" = "ls-remote" ]; then
  if [ "$4" = "old" ]; then echo 'abc\trefs/heads/old'; fi
  exit 0
fi
if [ "$1" = "push" ] && [ "$2" = "origin" ] && [ "$3" = "--delete" ]; then exit 0; fi
exit 0
`);
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "git"), 0o755);

    const r = runScript(root, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      EFK_RUN_IDS: "a1 a2 a3 a4",
      EFK_ARTIFACTS_ROOT: artifacts,
      EFK_CANCEL_REASON: "duplicate task",
    });
    expect(r.exitCode).toBe(0);
    const log = readFileSync(calls, "utf8");
    expect(log).toContain("gh:pr close 33 --comment Cancelled by efk: duplicate task --delete-branch");
    expect(log).toContain("gh:pr close 44 --comment Cancelled by efk: duplicate task --delete-branch");
    expect(log).not.toContain("gh:pr close 11");
    expect(log).not.toContain("gh:pr close 22");
    expect(log).toContain("git:push origin --delete old");
    expect(log.match(/git:push origin --delete old/g)?.length ?? 0).toBe(1);
    expect(log).not.toContain(" main");
  });

  test("AC-10: shared-branch protection and delete-at-most-once rules", () => {
    const root = tmp("efk-cancel-hook-shared-");
    const artifacts = join(root, ".factory", "artifacts");
    for (const [run, number, branch] of [["a1", 101, "shared"], ["a2", 102, "shared"], ["a3", 103, "shared"]] as const) {
      const dir = join(artifacts, run);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pr.json"), JSON.stringify({ number, branch, head_sha: "a".repeat(40) }));
    }

    const calls = join(root, "calls.log");
    const bin = tmp("fake-bin-shared-");
    writeFileSync(join(bin, "gh"), `#!/bin/sh
echo gh:$* >> ${calls}
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo '[]'; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  case "$3" in
    101) echo '{"state":"MERGED","headRefName":"shared"}' ;;
    102) echo '{"state":"CLOSED","headRefName":"shared"}' ;;
    103) echo '{"state":"OPEN","headRefName":"shared"}' ;;
  esac
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "close" ]; then exit 0; fi
exit 0
`);
    writeFileSync(join(bin, "git"), `#!/bin/sh
echo git:$* >> ${calls}
if [ "$1" = "ls-remote" ]; then echo 'abc\trefs/heads/shared'; exit 0; fi
if [ "$1" = "push" ] && [ "$2" = "origin" ] && [ "$3" = "--delete" ]; then exit 0; fi
exit 0
`);
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "git"), 0o755);

    const r = runScript(root, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      EFK_RUN_IDS: "a1 a2 a3",
      EFK_ARTIFACTS_ROOT: artifacts,
      EFK_CANCEL_REASON: "dup",
    });
    expect(r.exitCode).toBe(0);
    const log = readFileSync(calls, "utf8");
    expect(log).toContain("gh:pr close 103 --comment Cancelled by efk: dup --delete-branch");
    expect(log).not.toContain("git:push origin --delete shared");
  });

  test("AC-10: --dry-run and auth failure do not mutate", () => {
    const root = tmp("efk-cancel-hook-dry-");
    const artifacts = join(root, ".factory", "artifacts");
    mkdirSync(join(artifacts, "a1"), { recursive: true });
    writeFileSync(join(artifacts, "a1", "pr.json"), JSON.stringify({ number: 33, branch: "openb", head_sha: "a".repeat(40) }));

    const calls = join(root, "calls.log");
    const bin = tmp("fake-bin-");
    writeFileSync(join(bin, "gh"), `#!/bin/sh
echo gh:$* >> ${calls}
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$EFK_FAIL_AUTH" = "1" ]; then exit 1; fi
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '{"state":"OPEN","headRefName":"openb"}'; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "close" ]; then exit 0; fi
exit 0
`);
    writeFileSync(join(bin, "git"), `#!/bin/sh
echo git:$* >> ${calls}
exit 0
`);
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "git"), 0o755);

    const dry = Bun.spawnSync([process.execPath, SCRIPT, "--dry-run"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        EFK_RUN_IDS: "a1",
        EFK_ARTIFACTS_ROOT: artifacts,
        EFK_CANCEL_REASON: "dry",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(dry.exitCode).toBe(0);
    let log = readFileSync(calls, "utf8");
    expect(log).not.toContain("gh:pr close");
    expect(log).not.toContain("git:push origin --delete");

    const fail = runScript(root, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      EFK_RUN_IDS: "a1",
      EFK_ARTIFACTS_ROOT: artifacts,
      EFK_CANCEL_REASON: "x",
      EFK_FAIL_AUTH: "1",
    });
    expect(fail.exitCode).toBe(1);
    log = readFileSync(calls, "utf8");
    expect(log.split("\n").filter((l) => l.includes("pr close")).length).toBe(0);
  });
});
