import { describe, expect, test, afterEach } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, next } from "../src/commands/work";
import { rolesApprove } from "../src/commands/roles";
import { readEvents } from "../src/events";
import { cli, draft, echoPhrase, errCode, fakePrompter, mkCtx, writePlan } from "./helpers";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const mkSkill = () => `---\nname: x\ndescription: x\n---\n# x\n`;

type ApiReply = unknown | { __raw: string } | { __status: number; __stdout?: string; __stderr?: string };
type Scenario = { search: unknown[]; api: Record<string, ApiReply> };

function fakeGh(ctxRoot: string, scenario: Scenario): string {
  const dir = join(ctxRoot, "fake-gh");
  mkdirSync(dir, { recursive: true });
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const s = JSON.parse(readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));
const argv = process.argv.slice(2);
if (argv[0] === "api") {
  const key = argv[1];
  const v = s.api[key];
  if (!v) process.exit(1);
  process.stdout.write(JSON.stringify(v));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(gh, 0o755);
  return gh;
}

function addRepo(s: Scenario, owner: string, repo: string, dir: string, sha = "a".repeat(40)) {
  const nwo = `${owner}/${repo}`;
  s.api[`repos/${nwo}`] = { default_branch: "main", stargazers_count: 1, pushed_at: "2026-01-01T00:00:00Z", license: { spdx_id: "MIT" } };
  s.api[`repos/${nwo}/branches/main`] = { commit: { sha } };
  const path = dir ? `${dir}/SKILL.md` : "SKILL.md";
  s.api[`repos/${nwo}/git/trees/${sha}?recursive=1`] = { tree: [{ path, type: "blob", mode: "100644", sha: `${sha}-0` }], truncated: false };
  s.api[`repos/${nwo}/git/blobs/${sha}-0`] = { encoding: "base64", content: b64(mkSkill()) };
  return sha;
}

async function initWithPlan() {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx));
  await cli(ctx, "plan", "add", writePlan(ctx));
  await cli(ctx, "approve", "p1");
  return ctx;
}

afterEach(() => {
  delete process.env.EFK_GH;
  delete process.env.EFK_ACTOR;
  delete process.env.EFK_RUN_ID;
  delete process.env.EFK_CAPSULE_PATH;
});

describe("role prompt approvals", () => {
  test("AC-8: gate + approve event", async () => {
    const ctx = await initWithPlan();
    const scenario: Scenario = { search: [], api: {} };
    const sha = addRepo(scenario, "owner", "repo", "dir");
    process.env.EFK_GH = fakeGh(ctx.root, scenario);

    await cli(ctx, "skills", "ref", "owner/repo/dir", "--role", "engineer");
    expect(errCode(await cli(ctx, "next", "--role", "engineer"))).toBe("ROLE_PROMPT_UNAPPROVED");

    process.env.EFK_ACTOR = "human:tester";
    expect((await cli(ctx, "roles", "approve", "engineer")).code).toBe(0);
    const ok = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(ok.code).toBe(0);

    const ev = readEvents(ctx).findLast((e) => e.event === "role_prompt_approved");
    expect(ev?.prompt_sha256).toHaveLength(64);
    expect(ev?.prompt_body).toContain("#");
    expect(ev?.references?.[0]).toBe(`owner/repo/dir@${sha}`);

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), "# changed\n");
    expect(errCode(await cli(ctx, "next", "--role", "engineer"))).toBe("ROLE_PROMPT_UNAPPROVED");
  });

  test("AC-9: approval refusals and no lock while waiting", async () => {
    const ctx = await initWithPlan();
    process.env.EFK_ACTOR = "agent:x";
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("APPROVAL_REFUSED");
    process.env.EFK_ACTOR = "human:x";
    process.env.EFK_RUN_ID = "r1";
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_RUN_ID;
    process.env.EFK_CAPSULE_PATH = "/tmp/cap";
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_CAPSULE_PATH;
    expect(errCode(await cli(ctx, "roles", "approve", "reviewer"))).toBe("ROLE_STAGE_INVALID");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer", "--by-chat"))).toBe("USAGE");

    process.env.EFK_ACTOR = "human:tester";
    let gate!: (s: string) => void;
    ctx.prompter = {
      isInteractive: () => true,
      ask: async () => await new Promise<string>((resolve) => {
        gate = resolve;
      }),
    };
    const p = rolesApprove(ctx, "engineer");
    await new Promise((r) => setTimeout(r, 20));
    expect(() => board(ctx)).not.toThrow();
    gate("amber anchor basil birch cobalt comet"); // wrong first phrase is fine; command fails
    await expect(p).rejects.toThrow();
  });

  test("AC-10: prompt scan rejects hidden/control/secret/long", async () => {
    const ctx = await initWithPlan();
    process.env.EFK_ACTOR = "human:tester";

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), "# ok\nzero\u200Bwidth\n");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("ROLE_PROMPT_REJECTED");

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), "# ok\n\u001b[31m\n");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("ROLE_PROMPT_REJECTED");

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), "token=sk-abcdefghijklmnopqrstuvwxyz123456\n");
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("ROLE_PROMPT_REJECTED");

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), `${Array.from({ length: 121 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
    expect(errCode(await cli(ctx, "roles", "approve", "engineer"))).toBe("ROLE_PROMPT_REJECTED");
  });

  test("AC-11: roles diff source is event log and escapes hidden chars", async () => {
    const ctx = await initWithPlan();
    const diff0 = await cli(ctx, "roles", "diff", "engineer");
    expect(diff0.out).toContain("no approved version yet");

    process.env.EFK_ACTOR = "human:tester";
    ctx.prompter = fakePrompter(echoPhrase);
    await cli(ctx, "roles", "approve", "engineer");

    const other = join(ctx.root, ".factory/roles/reviewer.md");
    writeFileSync(other, "# unrelated\n");
    const before = (await cli(ctx, "roles", "diff", "engineer")).out;

    writeFileSync(join(ctx.root, ".factory/roles/engineer.md"), "# engineer\nchanged\u200B\n");
    const after = await cli(ctx, "roles", "diff", "engineer");
    expect(after.out).toContain("\\u200b");
    expect(before).not.toBe(after.out);
  });

  test("AC-12: ungated roles still work", async () => {
    const ctx = await initWithPlan();
    const out = next(ctx, "engineer");
    expect(typeof out).toBe("object");
    const actors = readEvents(ctx).map((e) => e.actor?.id ?? "");
    expect(actors.includes("unknown")).toBe(false);
  });
});
