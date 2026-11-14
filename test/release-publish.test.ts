import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const RELEASE = join(REPO, "factory", "release.ts");
const SHA = "a".repeat(40);

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sh(cmd: string[], cwd: string, env: Record<string, string>) {
  return Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
}

function fakeGh(dir: string, state: "OPEN" | "MERGED" = "OPEN", mergeable = "MERGEABLE") {
  const log = join(dir, "gh.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "pr view")
    s="${state}"; [ -f "${dir}/merged" ] && s=MERGED
    printf '{"headRefOid":"${SHA}","baseRefName":"main","state":"%s","mergeCommit":{"oid":"m"},"mergeable":"${mergeable}"}\n' "$s" ;;
  "pr merge")
    touch "${dir}/merged"
    exit 0 ;;
esac
exit 0
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return log;
}

function fakeBun(dir: string) {
  const log = join(dir, "bun.log");
  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
echo "$*" >> "${log}"
exit 0
`,
  );
  chmodSync(join(dir, "bun"), 0o755);
  return log;
}

function setupRoot(withScript = true) {
  const root = tmp("efk-release-publish-");
  mkdirSync(join(root, ".factory", "artifacts", "r1"), { recursive: true });
  mkdirSync(join(root, ".factory", "runs", "r1"), { recursive: true });
  writeFileSync(join(root, ".factory", "artifacts", "r1", "pr.json"), JSON.stringify({ number: 9, branch: "b", head_sha: SHA }));
  if (withScript) {
    mkdirSync(join(root, "desktop", "scripts"), { recursive: true });
    writeFileSync(join(root, "desktop", "scripts", "publish-local.ts"), "console.log('ok')\n");
  }
  return root;
}

// measured p95 2753ms x3
test("AC-12: merged path spawns publisher when enabled and logs skip reasons otherwise", async () => {
  const shim1 = tmp("efk-shim-");
  fakeGh(shim1, "OPEN", "MERGEABLE");
  fakeBun(shim1);

  const root = setupRoot(true);
  const feed = join(root, "feed");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");

  const r = sh([process.execPath, RELEASE], root, {
    PATH: `${shim1}:${process.env.PATH ?? ""}`,
    EFK_RUN_ID: "r1",
    HOME: root,
    EFK_UPDATE_FEED: feed,
    EFK_NO_PUBLISH: "",
  });
  expect(r.exitCode).toBe(0);
  const releaseLog = readFileSync(join(root, ".factory", "runs", "r1", "release.log"), "utf8");
  expect(releaseLog).toContain("MERGED");
  expect(releaseLog).toContain("PUBLISH_SPAWNED");

  const shim2 = tmp("efk-shim-");
  fakeGh(shim2, "OPEN", "MERGEABLE");
  fakeBun(shim2);
  const rootNoEnv = setupRoot(true);
  const rNoEnv = sh([process.execPath, RELEASE], rootNoEnv, {
    PATH: `${shim2}:${process.env.PATH ?? ""}`,
    EFK_RUN_ID: "r1",
    HOME: rootNoEnv,
    EFK_UPDATE_FEED: join(rootNoEnv, "feed"),
    EFK_NO_PUBLISH: "1",
  });
  expect(rNoEnv.exitCode).toBe(0);
  expect(readFileSync(join(rootNoEnv, ".factory", "runs", "r1", "release.log"), "utf8")).toContain("PUBLISH_SKIPPED NO_PUBLISH_ENV");

  const shim3 = tmp("efk-shim-");
  fakeGh(shim3, "OPEN", "MERGEABLE");
  fakeBun(shim3);
  const rootNotEnabled = setupRoot(true);
  const rNotEnabled = sh([process.execPath, RELEASE], rootNotEnabled, {
    PATH: `${shim3}:${process.env.PATH ?? ""}`,
    EFK_RUN_ID: "r1",
    HOME: rootNotEnabled,
    EFK_UPDATE_FEED: join(rootNotEnabled, "feed"),
    EFK_NO_PUBLISH: "",
  });
  expect(rNotEnabled.exitCode).toBe(0);
  expect(readFileSync(join(rootNotEnabled, ".factory", "runs", "r1", "release.log"), "utf8")).toContain("PUBLISH_SKIPPED NOT_ENABLED");

  const shim4 = tmp("efk-shim-");
  fakeGh(shim4, "OPEN", "MERGEABLE");
  fakeBun(shim4);
  const rootNoScript = setupRoot(false);
  const feedNoScript = join(rootNoScript, "feed");
  mkdirSync(feedNoScript, { recursive: true });
  writeFileSync(join(feedNoScript, "enabled"), "");
  const rNoScript = sh([process.execPath, RELEASE], rootNoScript, {
    PATH: `${shim4}:${process.env.PATH ?? ""}`,
    EFK_RUN_ID: "r1",
    HOME: rootNoScript,
    EFK_UPDATE_FEED: feedNoScript,
    EFK_NO_PUBLISH: "",
  });
  expect(rNoScript.exitCode).toBe(0);
  expect(readFileSync(join(rootNoScript, ".factory", "runs", "r1", "release.log"), "utf8")).toContain("PUBLISH_SKIPPED NO_SCRIPT");
}, 9000);

test("AC-12: release exit codes remain 10/11/12 for merged/head-moved/conflict", () => {
  const shim = tmp("efk-shim2-");
  fakeBun(shim);

  const mergedGh = tmp("efk-gh-merged-");
  fakeGh(mergedGh, "MERGED", "MERGEABLE");
  const rootMerged = setupRoot(true);
  mkdirSync(join(rootMerged, "feed"), { recursive: true });
  writeFileSync(join(rootMerged, "feed", "enabled"), "");
  const rm = sh([process.execPath, RELEASE], rootMerged, { PATH: `${mergedGh}:${shim}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r1", HOME: rootMerged, EFK_UPDATE_FEED: join(rootMerged, "feed") });
  expect(rm.exitCode).toBe(10);

  const movedGh = tmp("efk-gh-moved-");
  writeFileSync(
    join(movedGh, "gh"),
    `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then
  printf '{"headRefOid":"${"b".repeat(40)}","baseRefName":"main","state":"OPEN","mergeCommit":{"oid":"m"},"mergeable":"MERGEABLE"}\n'
fi
exit 0
`,
  );
  chmodSync(join(movedGh, "gh"), 0o755);
  const rootMoved = setupRoot(true);
  const r11 = sh([process.execPath, RELEASE], rootMoved, { PATH: `${movedGh}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r1", HOME: rootMoved });
  expect(r11.exitCode).toBe(11);

  const conflictGh = tmp("efk-gh-conflict-");
  fakeGh(conflictGh, "OPEN", "CONFLICTING");
  const rootConflict = setupRoot(true);
  const r12 = sh([process.execPath, RELEASE], rootConflict, { PATH: `${conflictGh}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r1", HOME: rootConflict });
  expect(r12.exitCode).toBe(12);
});
