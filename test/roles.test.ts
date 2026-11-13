import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";

type Scenario = { search: unknown[]; api: Record<string, unknown> };
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const mkSkill = (name: string) => `---\nname: ${name}\ndescription: desc\n---\n# ${name}\n`;

function fakeGh(ctxRoot: string, scenario: Scenario): string {
  const dir = join(ctxRoot, "fake-gh");
  mkdirSync(dir, { recursive: true });
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const s = JSON.parse(readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));
const argv = process.argv.slice(2);
if (argv[0] === "search" && argv[1] === "code") { process.stdout.write(JSON.stringify(s.search)); process.exit(0); }
if (argv[0] === "api") { process.stdout.write(JSON.stringify(s.api[argv[1]])); process.exit(0); }
process.exit(1);
`,
  );
  chmodSync(gh, 0o755);
  return gh;
}

function addRepo(s: Scenario, owner: string, repo: string, dir: string, sha: string) {
  const nwo = `${owner}/${repo}`;
  const path = dir ? `${dir}/SKILL.md` : "SKILL.md";
  s.search.push({ repository: { nameWithOwner: nwo }, path });
  s.api[`repos/${nwo}`] = { default_branch: "main", stargazers_count: 1, pushed_at: "2026-01-01T00:00:00Z", license: { spdx_id: "MIT" } };
  s.api[`repos/${nwo}/branches/main`] = { commit: { sha } };
  s.api[`repos/${nwo}/git/trees/${sha}?recursive=1`] = {
    tree: [{ path, type: "blob", mode: "100644", sha: `${sha}-0` }],
    truncated: false,
  };
  s.api[`repos/${nwo}/git/blobs/${sha}-0`] = { encoding: "base64", content: b64(mkSkill("tone")) };
}

async function initWriter() {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx, (d) => {
    d.roles = [
      { id: "tech-lead", stage: "PLAN" },
      { id: "writer", stage: "PRODUCE" },
      { id: "reviewer", stage: "VERIFY" },
      { id: "releaser", stage: "RELEASE" },
    ];
  }));
  await cli(ctx, "plan", "add", writePlan(ctx, "plan.yaml", (s) => s.replace("role: engineer", "role: writer")));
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
  // measured p95 10290ms x3
  test("AC-8: gate + approve + re-edit", async () => {
    const ctx = await initWriter();
    const scenario: Scenario = { search: [], api: {} };
    const sha = "c".repeat(40);
    addRepo(scenario, "owner", "repo", "dir", sha);
    process.env.EFK_GH = fakeGh(ctx.root, scenario);

    const auditor = join(ctx.root, "pass-auditor.ts");
    writeFileSync(
      auditor,
      "const stdin = await Bun.stdin.text(); const nonce = /EFK-AUDIT-([0-9a-f]{32})/.exec(stdin)?.[1] ?? ''; process.stdout.write(`EFK-AUDIT-${nonce} {\"verdict\":\"pass\",\"reasons\":[\"ok\"]}\\n`);",
    );
    const cfg = Bun.YAML.parse(readFileSync(join(ctx.root, ".factory/efk.yaml"), "utf8")) as Record<string, unknown>;
    cfg.skills = { audit_cmd: `bun ${auditor}` };
    writeFileSync(join(ctx.root, ".factory/efk.yaml"), Bun.YAML.stringify(cfg));

    expect((await cli(ctx, "skills", "audit", "owner/repo/dir")).code).toBe(0);
    expect((await cli(ctx, "skills", "ref", "owner/repo/dir", "--role", "writer")).code).toBe(0);
    expect(errCode(await cli(ctx, "next", "--role", "writer"))).toBe("ROLE_PROMPT_UNAPPROVED");

    process.env.EFK_ACTOR = "human:test";
    delete process.env.EFK_RUN_ID;
    delete process.env.EFK_CAPSULE_PATH;
    const approve = await cli(ctx, "roles", "approve", "writer");
    expect(approve.code).toBe(0);

    const next = await cli(ctx, "next", "--role", "writer");
    expect(next.code).toBe(0);

    const log = readFileSync(join(ctx.root, ".factory/events.jsonl"), "utf8");
    expect(log).toContain("role_prompt_approved");
    expect(log).toContain(`owner/repo/dir@${sha}`);

    const p = join(ctx.root, ".factory/roles/writer.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}\nedit`);
    expect(errCode(await cli(ctx, "next", "--role", "writer"))).toBe("ROLE_PROMPT_UNAPPROVED");
  }, 31000);

  test("AC-9: refusal modes and --by-chat usage", async () => {
    const ctx = await initWriter();
    process.env.EFK_ACTOR = "agent:x";
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("APPROVAL_REFUSED");
    process.env.EFK_ACTOR = "human:x";
    process.env.EFK_RUN_ID = "r1";
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_RUN_ID;
    process.env.EFK_CAPSULE_PATH = "/tmp/cap";
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("APPROVAL_REFUSED");
    delete process.env.EFK_CAPSULE_PATH;
    expect(errCode(await cli(ctx, "roles", "approve", "writer", "--by-chat", "--quote", "yes"))).toBe("APPROVAL_CHAT_DISABLED");
    expect(errCode(await cli(ctx, "roles", "approve", "reviewer"))).toBe("ROLE_STAGE_INVALID");
  });

  test("AC-10: prompt scan rejects hidden/control/secret/line-count", async () => {
    const ctx = await initWriter();
    const p = join(ctx.root, ".factory/roles/writer.md");
    writeFileSync(p, "# x\nzero\u200bwidth\n");
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("ROLE_PROMPT_REJECTED");
    writeFileSync(p, "# x\n\u001b[31m\n");
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("ROLE_PROMPT_REJECTED");
    writeFileSync(p, "# x\nsk-abcdefghijklmnopqrstuvwxyz123456\n");
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("ROLE_PROMPT_REJECTED");
    writeFileSync(p, Array.from({ length: 121 }, (_, i) => `line ${i + 1}`).join("\n"));
    expect(errCode(await cli(ctx, "roles", "approve", "writer"))).toBe("ROLE_PROMPT_REJECTED");
  });

  test("AC-11: diff from event log with escaping", async () => {
    const ctx = await initWriter();
    const noApproval = await cli(ctx, "roles", "diff", "writer");
    expect(noApproval.out).toContain("no approved version yet");

    expect((await cli(ctx, "roles", "approve", "writer")).code).toBe(0);
    const p = join(ctx.root, ".factory/roles/writer.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}\nnew\u200bline\n`);
    const d = await cli(ctx, "roles", "diff", "writer");
    expect(d.out).toContain("+new\\u200bline");

    expect(d.out).toContain("--- approved/writer.md");
    expect(d.out).toContain("+++ current/writer.md");

    const other = join(ctx.root, ".factory/roles/reviewer.md");
    writeFileSync(other, "mutated");
    const again = await cli(ctx, "roles", "diff", "writer");
    expect(again.out).toBe(d.out);
  });

  test("AC-9: concurrent board works while challenge waits", async () => {
    let releaseAsk: ((value?: void) => void) | null = null;
    const ctx = mkCtx({
      prompter: {
        isInteractive: () => true,
        ask: async (p: string) => {
          await new Promise<void>((resolve) => {
            releaseAsk = resolve;
          });
          return /phrase to confirm: (.*)\n/.exec(p)?.[1] ?? "";
        },
      },
    });
    await cli(ctx, "init", "--from", draft(ctx));

    const approving = cli(ctx, "roles", "approve", "engineer");
    const b = await cli(ctx, "board");
    expect(b.code).toBe(0);
    if (releaseAsk) (releaseAsk as (value?: void) => void)();
    await approving;
  });
});
