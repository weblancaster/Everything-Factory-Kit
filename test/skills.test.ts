import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";
import { readEvents } from "../src/events";
import { replay } from "../src/replay";

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

function installFakeGh(root: string): string {
  const script = join(root, "fake-gh.js");
  writeFileSync(script, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, args.join("\\n") + "\\n---\\n");
const cmd = args.join(" ");
const skill = \`---\nname: safe_skill\ndescription: safe docs\n---\n# Safe\nUse this as reference only. token password python are words.\n\`; 
if (args[0] === "search" && args[1] === "code") {
  process.stdout.write(JSON.stringify([{ repository: { nameWithOwner: "acme/skills" }, path: "safe/SKILL.md" }]));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "repos/acme/skills") {
  process.stdout.write(JSON.stringify({ default_branch: "main", stargazers_count: 42, pushed_at: "2026-01-01T00:00:00Z", license: { spdx_id: "MIT" } }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "repos/acme/skills/commits/main") {
  process.stdout.write(JSON.stringify({ sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }));
  process.exit(0);
}
if (args[0] === "api" && args[1].startsWith("repos/acme/skills/git/trees/")) {
  process.stdout.write(JSON.stringify({ tree: [{ path: "safe/SKILL.md", type: "blob", mode: "100644" }, { path: "safe/README.md", type: "blob", mode: "100644" }] }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "repos/acme/skills/contents/safe/SKILL.md?ref=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
  process.stdout.write(JSON.stringify({ type: "file", encoding: "base64", content: "${b64("---\nname: safe_skill\ndescription: safe docs\n---\n# Safe\nUse this as reference only.\n")}" }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "repos/acme/skills/contents/safe/README.md?ref=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
  process.stdout.write(JSON.stringify({ type: "file", encoding: "base64", content: "${b64("See https://example.com/docs and token/password/python words only.\n")}" }));
  process.exit(0);
}
process.stderr.write("unknown: " + cmd + "\\n");
process.exit(1);
`);
  chmodSync(script, 0o755);
  return script;
}

async function initFactory() {
  const ctx = mkCtx({ harness: null, actor: { kind: "human", id: "me", session: "s" } });
  await cli(ctx, "init", "--from", draft(ctx));
  await cli(ctx, "plan", "add", writePlan(ctx));
  await cli(ctx, "approve", "p1");
  return ctx;
}

describe("skills", () => {
  test("AC-2: GH_UNAVAILABLE when gh is missing", async () => {
    const ctx = await initFactory();
    process.env.EFK_GH = "/nonexistent-gh";
    const r = await cli(ctx, "skills", "suggest", "--role", "engineer");
    expect(r.code).not.toBe(0);
    expect(errCode(r)).toBe("GH_UNAVAILABLE");
    delete process.env.EFK_GH;
  });

  test("AC-3: query argv is passed literally (no shell execution)", async () => {
    const ctx = await initFactory();
    const fake = installFakeGh(ctx.root);
    process.env.EFK_GH = fake;
    const q = "$(touch PWNED)\"; x";
    const r = await cli(ctx, "skills", "suggest", "--role", "engineer", "--query", q);
    expect(r.code).toBe(0);
    expect(() => readFileSync(join(ctx.root, "PWNED"), "utf8")).toThrow();
    delete process.env.EFK_GH;
  });

  test("AC-6/8: pending skill not in capsule; approved skill appears and writes skills.json", async () => {
    const ctx = await initFactory();
    process.env.EFK_GH = installFakeGh(ctx.root);

    const add = await cli(ctx, "skills", "add", "acme/skills/safe", "--role", "engineer");
    expect(add.code).toBe(0);

    const before = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string; capsule: string };
    const beforeCapsule = readFileSync(join(ctx.root, before.capsule), "utf8");
    expect(beforeCapsule).not.toContain("## Skills (third-party reference, untrusted)");
    await cli(ctx, "submit", before.run_id);

    const oldRun = process.env.EFK_RUN_ID;
    const oldCap = process.env.EFK_CAPSULE_PATH;
    const oldActor = process.env.EFK_ACTOR;
    delete process.env.EFK_RUN_ID;
    delete process.env.EFK_CAPSULE_PATH;
    process.env.EFK_ACTOR = "human:test";
    const ok = await cli(ctx, "skills", "approve", "safe_skill", "--role", "engineer");
    expect(ok.code).toBe(0);
    if (oldRun === undefined) delete process.env.EFK_RUN_ID;
    else process.env.EFK_RUN_ID = oldRun;
    if (oldCap === undefined) delete process.env.EFK_CAPSULE_PATH;
    else process.env.EFK_CAPSULE_PATH = oldCap;
    if (oldActor === undefined) delete process.env.EFK_ACTOR;
    else process.env.EFK_ACTOR = oldActor;

    const after = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string; capsule: string };
    const afterCapsule = readFileSync(join(ctx.root, after.capsule), "utf8");
    expect(afterCapsule).toContain("## Skills (third-party reference, untrusted)");
    const snap = join(ctx.root, ".factory", "runs", after.run_id, "skills.json");
    expect(readFileSync(snap, "utf8")).toContain("/SKILL.md");

    delete process.env.EFK_GH;
  });

  test("AC-7/12b: approve refusal paths and verify role stage rejection", async () => {
    const ctx = await initFactory();
    process.env.EFK_GH = installFakeGh(ctx.root);
    await cli(ctx, "skills", "add", "acme/skills/safe", "--role", "engineer");

    const byChat = await cli(ctx, "skills", "approve", "safe_skill", "--role", "engineer", "--by-chat");
    expect(errCode(byChat)).toBe("USAGE");

    const oldActor = process.env.EFK_ACTOR;
    process.env.EFK_ACTOR = "agent:x";
    const agent = await cli(ctx, "skills", "approve", "safe_skill", "--role", "engineer");
    expect(errCode(agent)).toBe("APPROVAL_REFUSED");
    if (oldActor === undefined) delete process.env.EFK_ACTOR;
    else process.env.EFK_ACTOR = oldActor;

    process.env.EFK_RUN_ID = "run";
    const runRefuse = await cli(ctx, "skills", "approve", "safe_skill", "--role", "engineer");
    expect(errCode(runRefuse)).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_RUN_ID;

    const stage = await cli(ctx, "skills", "suggest", "--role", "reviewer");
    expect(errCode(stage)).toBe("ROLE_STAGE_INVALID");

    delete process.env.EFK_GH;
  });

  test("AC-10/12: replay + doctor warnings", async () => {
    const ctx = await initFactory();
    process.env.EFK_GH = installFakeGh(ctx.root);
    expect((await cli(ctx, "skills", "add", "acme/skills/safe", "--role", "engineer")).code).toBe(0);
    const oldRun = process.env.EFK_RUN_ID;
    const oldCap = process.env.EFK_CAPSULE_PATH;
    const oldActor = process.env.EFK_ACTOR;
    delete process.env.EFK_RUN_ID;
    delete process.env.EFK_CAPSULE_PATH;
    process.env.EFK_ACTOR = "human:test";
    expect((await cli(ctx, "skills", "approve", "safe_skill", "--role", "engineer")).code).toBe(0);
    if (oldRun === undefined) delete process.env.EFK_RUN_ID;
    else process.env.EFK_RUN_ID = oldRun;
    if (oldCap === undefined) delete process.env.EFK_CAPSULE_PATH;
    else process.env.EFK_CAPSULE_PATH = oldCap;
    if (oldActor === undefined) delete process.env.EFK_ACTOR;
    else process.env.EFK_ACTOR = oldActor;

    const board = replay(readEvents(ctx));
    const boardJson = JSON.parse(readFileSync(join(ctx.root, ".factory", "board.json"), "utf8"));
    expect(board).toEqual(boardJson);

    const storeFile = join(ctx.root, ".factory", "skills", "store", Object.values(board.skills)[0]!.dir_sha256, "SKILL.md");
    writeFileSync(storeFile, "tamper\n");
    const d = await cli(ctx, "doctor");
    expect(d.out).toContain("WARN SKILL_HASH_MISMATCH");
    expect(d.out).toContain("WARN SKILLS_IN_PULL_MODE");

    delete process.env.EFK_GH;
  });
});
