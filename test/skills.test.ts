import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, mkCtx } from "./helpers";

type Scenario = {
  officialSearch: unknown[];
  wideSearch: unknown[];
  api: Record<string, unknown>;
};

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const mkSkill = (name: string, description = "desc") => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

function writeScenario(ctxRoot: string, scenario: Scenario): string {
  const dir = join(ctxRoot, "fake-gh");
  mkdirSync(dir, { recursive: true });
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  return scenarioPath;
}

function fakeGh(ctxRoot: string, scenarioPath: string): { gh: string; callsPath: string } {
  const dir = join(ctxRoot, "fake-gh");
  const callsPath = join(dir, "calls.log");
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const scenarioPath = ${JSON.stringify(scenarioPath)};
const callsPath = ${JSON.stringify(callsPath)};
const s = JSON.parse(readFileSync(scenarioPath, "utf8"));
const argv = process.argv.slice(2);
appendFileSync(callsPath, argv.join("\\t") + "\\n");
if (argv[0] === "search" && argv[1] === "code") {
  const owned = argv.includes("--owner");
  process.stdout.write(JSON.stringify(owned ? s.officialSearch : s.wideSearch));
  process.exit(0);
}
if (argv[0] === "api") {
  const key = argv[1];
  if (!(key in s.api)) process.exit(1);
  process.stdout.write(JSON.stringify(s.api[key]));
  process.exit(0);
}
process.exit(1);
`,
  );
  chmodSync(gh, 0o755);
  return { gh, callsPath };
}

function addRepo(s: Scenario, spec: { owner: string; repo: string; path: string; sha: string; stars?: number; pushed?: string; description?: string }) {
  const nwo = `${spec.owner}/${spec.repo}`;
  s.api[`repos/${nwo}`] = {
    default_branch: "main",
    stargazers_count: spec.stars ?? 1,
    pushed_at: spec.pushed ?? "2026-01-01T00:00:00Z",
    license: { spdx_id: "MIT" },
  };
  s.api[`repos/${nwo}/branches/main`] = { commit: { sha: spec.sha } };
  s.api[`repos/${nwo}/git/trees/${spec.sha}?recursive=1`] = {
    tree: [{ path: spec.path, type: "blob", mode: "100644", sha: `${spec.sha}-0` }],
    truncated: false,
  };
  s.api[`repos/${nwo}/git/blobs/${spec.sha}-0`] = { encoding: "base64", content: b64(mkSkill(spec.path.split("/").at(-2) ?? "skill", spec.description)) };
}

async function initFactory(mod: (d: Record<string, unknown>) => void = () => {}) {
  const ctx = mkCtx();
  await cli(ctx, "init", "--from", draft(ctx, mod));
  return ctx;
}

afterEach(() => {
  delete process.env.EFK_GH;
});

describe("skills suggest tiers", () => {
  test("AC-1: official search first and owner-scoped by default", async () => {
    const ctx = await initFactory();
    const scenario: Scenario = { officialSearch: [], wideSearch: [], api: {} };
    addRepo(scenario, { owner: "openai", repo: "skills", path: "writer/SKILL.md", sha: "a".repeat(40), description: "writer workflow" });
    scenario.officialSearch.push({ repository: { nameWithOwner: "openai/skills" }, path: "writer/SKILL.md" });
    const scenarioPath = writeScenario(ctx.root, scenario);
    const { gh, callsPath } = fakeGh(ctx.root, scenarioPath);
    process.env.EFK_GH = gh;

    const out = await cli(ctx, "skills", "suggest", "--query", "writer", "--json");
    expect(out.code).toBe(0);
    const parsed = JSON.parse(out.out) as { suggestions: Array<{ skills: Array<{ tier: string }> }> };
    expect(parsed.suggestions[0]?.skills[0]?.tier).toBe("official");

    const calls = readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean);
    const searches = calls.filter((line) => line.startsWith("search\tcode\t"));
    expect(searches.length).toBe(1);
    expect(searches[0]).toContain("--owner\topenai");
    expect(searches[0]).not.toContain("\t--wide\t");
    expect(searches[0]).not.toContain("community");
  });

  test("AC-2: custom official_orgs narrows owners", async () => {
    const ctx = await initFactory((d) => {
      d.skills = { official_orgs: ["acme"] };
    });
    const scenario: Scenario = { officialSearch: [], wideSearch: [], api: {} };
    const scenarioPath = writeScenario(ctx.root, scenario);
    const { gh, callsPath } = fakeGh(ctx.root, scenarioPath);
    process.env.EFK_GH = gh;

    const out = await cli(ctx, "skills", "suggest", "--query", "writer", "--json");
    expect(out.code).toBe(0);
    const calls = readFileSync(callsPath, "utf8");
    expect(calls).toContain("--owner\tacme");
    expect(calls).not.toContain("--owner\topenai");
  });

  test(
    "AC-3/4: candidates are tiered skills.sh and --wide appends community",
    async () => {
    const ctx = await initFactory();
    const scenario: Scenario = { officialSearch: [], wideSearch: [], api: {} };

    addRepo(scenario, { owner: "openai", repo: "skills", path: "official/SKILL.md", sha: "b".repeat(40), description: "official" });
    scenario.officialSearch.push({ repository: { nameWithOwner: "openai/skills" }, path: "official/SKILL.md" });

    addRepo(scenario, { owner: "community", repo: "pack", path: "skills/tone/SKILL.md", sha: "c".repeat(40), description: "candidate" });
    // skills.sh lookup resolves by scanning tree for */SKILL.md whose final directory name matches candidate id
    scenario.api[`repos/community/pack/git/trees/${"c".repeat(40)}?recursive=1`] = {
      tree: [{ path: "skills/tone/SKILL.md", type: "blob", mode: "100644", sha: `${"c".repeat(40)}-0` }],
      truncated: false,
    };

    addRepo(scenario, { owner: "someone", repo: "else", path: "x/SKILL.md", sha: "d".repeat(40), description: "community" });
    scenario.wideSearch.push({ repository: { nameWithOwner: "someone/else" }, path: "x/SKILL.md" });

    const scenarioPath = writeScenario(ctx.root, scenario);
    const { gh, callsPath } = fakeGh(ctx.root, scenarioPath);
    process.env.EFK_GH = gh;

    const narrow = await cli(ctx, "skills", "suggest", "--query", "unrelated", "--candidate", "skills.sh:community/pack/tone", "--json");
    expect(narrow.code).toBe(0);
    const narrowParsed = JSON.parse(narrow.out) as { suggestions: Array<{ skills: Array<{ source: string; tier: string }> }> };
    expect(narrowParsed.suggestions[0]?.skills.map((s) => s.tier)).toEqual(["skills.sh"]);

    const wide = await cli(ctx, "skills", "suggest", "--query", "community", "--candidate", "skills.sh:community/pack/tone", "--wide", "--json");
    expect(wide.code).toBe(0);
    const wideParsed = JSON.parse(wide.out) as { suggestions: Array<{ skills: Array<{ tier: string }> }> };
    expect(wideParsed.suggestions[0]?.skills.map((s) => s.tier)).toEqual(["skills.sh", "community"]);

    const calls = readFileSync(callsPath, "utf8").trim().split("\n").filter((line) => line.startsWith("search\tcode\t"));
    // one scoped search for narrow + scoped+wide for second command
    expect(calls.length).toBe(3);
    expect(calls[0]).toContain("--owner\topenai");
    expect(calls[1]).toContain("--owner\topenai");
    expect(calls[2]).not.toContain("--owner\t");
  },
  // This case does multiple CLI invocations and can exceed Bun's 5s default on busy CI hosts.
  20_000,
  );
});
