import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const RELEASE = join(REPO, "factory", "release.ts");
const SHA = "a".repeat(40);

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeGh(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then
  if [ "$5" = "headRefOid,baseRefName,state,mergeCommit" ]; then
    if [ -f "${join(root, "merged")}" ]; then
      printf '{"headRefOid":"${SHA}","baseRefName":"main","state":"MERGED","mergeCommit":{"oid":"m"}}\\n'
    else
      printf '{"headRefOid":"${SHA}","baseRefName":"main","state":"OPEN","mergeCommit":{"oid":"m"}}\\n'
    fi
  elif [ "$5" = "mergeable" ]; then
    printf '{"mergeable":"MERGEABLE"}\\n'
  else
    printf '{"state":"MERGED","mergeCommit":{"oid":"m"}}\\n'
  fi
  exit 0
fi
if [ "$1 $2" = "pr merge" ]; then touch "${join(root, "merged")}"; exit 0; fi
exit 0
`,
  );
  chmodSync(gh, 0o755);
  return bin;
}

function fakeBun(root: string): string {
  const bun = join(root, "bin", "bun");
  writeFileSync(
    bun,
    `#!/bin/sh
echo "$*" >> "${join(root, "spawn.log")}"
echo "EFK_NO_PUBLISH=\${EFK_NO_PUBLISH:-}" >> "${join(root, "spawn.log")}"
exit 0
`,
  );
  chmodSync(bun, 0o755);
  return bun;
}

function setupRun(root: string, runId: string): void {
  mkdirSync(join(root, ".factory", "artifacts", runId), { recursive: true });
  mkdirSync(join(root, ".factory", "runs", runId), { recursive: true });
  writeFileSync(join(root, ".factory", "artifacts", runId, "pr.json"), JSON.stringify({ number: 1, head_sha: SHA }));
  writeFileSync(join(root, ".factory", "runs", runId, "verified-head.json"), JSON.stringify({ head_sha: SHA }));
}

test("AC-12: merged path spawns publisher when enabled and script exists", () => {
  const root = tmp("efk-release-publish-");
  setupRun(root, "r1");
  mkdirSync(join(root, "desktop", "scripts"), { recursive: true });
  writeFileSync(join(root, "desktop", "scripts", "publish-local.ts"), "console.log('ok')");
  const feed = join(root, "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");

  const ghBin = fakeGh(root);
  fakeBun(root);
  const env = { ...process.env, PATH: `${ghBin}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r1", EFK_UPDATE_FEED: feed } as Record<string, string>;
  delete env.EFK_NO_PUBLISH;
  const r = Bun.spawnSync([process.execPath, RELEASE], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  const log = readFileSync(join(root, ".factory", "runs", "r1", "release.log"), "utf8");
  expect(log).toContain("PUBLISH_SPAWNED");
});

test("AC-12: skip reasons NO_PUBLISH_ENV / NOT_ENABLED / NO_SCRIPT", () => {
  const root = tmp("efk-release-skip-");
  setupRun(root, "r2");
  const ghBin = fakeGh(root);
  fakeBun(root);

  const feed = join(root, "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  let r = Bun.spawnSync([process.execPath, RELEASE], {
    cwd: root,
    env: { ...process.env, PATH: `${ghBin}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r2", EFK_UPDATE_FEED: feed, EFK_NO_PUBLISH: "1" },
  });
  expect(r.exitCode).toBe(0);
  let log = readFileSync(join(root, ".factory", "runs", "r2", "release.log"), "utf8");
  expect(log).toContain("PUBLISH_SKIPPED NO_PUBLISH_ENV");

  setupRun(root, "r3");
  rmSync(join(root, "merged"), { force: true });
  const env3 = { ...process.env, PATH: `${ghBin}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r3", EFK_UPDATE_FEED: join(root, "no-enabled") } as Record<string, string>;
  delete env3.EFK_NO_PUBLISH;
  r = Bun.spawnSync([process.execPath, RELEASE], {
    cwd: root,
    env: env3,
  });
  expect(r.exitCode).toBe(0);
  log = readFileSync(join(root, ".factory", "runs", "r3", "release.log"), "utf8");
  expect(log).toContain("PUBLISH_SKIPPED NOT_ENABLED");

  setupRun(root, "r4");
  rmSync(join(root, "merged"), { force: true });
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  const env4 = { ...process.env, PATH: `${ghBin}:${process.env.PATH ?? ""}`, EFK_RUN_ID: "r4", EFK_UPDATE_FEED: feed } as Record<string, string>;
  delete env4.EFK_NO_PUBLISH;
  r = Bun.spawnSync([process.execPath, RELEASE], {
    cwd: root,
    env: env4,
  });
  expect(r.exitCode).toBe(0);
  log = readFileSync(join(root, ".factory", "runs", "r4", "release.log"), "utf8");
  expect(log).toContain("PUBLISH_SKIPPED NO_SCRIPT");
});
