import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");
const README = join(ROOT, "README.md");
const REFERENCE = join(ROOT, "docs", "reference.md");
const CONTRIBUTING = join(ROOT, "CONTRIBUTING.md");
const SECURITY = join(ROOT, "SECURITY.md");
const LICENSE = join(ROOT, "LICENSE");
const FIXTURE = join(ROOT, "test", "fixtures", "readme-v1.md");

const read = (p: string) => readFileSync(p, "utf8");

describe("oss README/docs package", () => {
  test("AC-1 README heading order", () => {
    const md = read(README);
    expect(md.split("\n")[0]).toBe("# Everything Factory Kit (EFK)");
    const h2 = [...md.matchAll(/^## .+$/gm)].map((m) => m[0]);
    expect(h2).toEqual([
      "## Why",
      "## How it works",
      "## Quick start",
      "## Bring your own agents",
      "## Examples",
      "## Watch it run",
      "## Built by itself",
      "## Reference",
      "## Contributing",
      "## Security",
      "## License",
    ]);
  });

  test("AC-2 moved reference lines remain verbatim", () => {
    const old = read(FIXTURE);
    const ref = read(REFERENCE);

    const pipelineStart = old.indexOf("Pipeline (fixed):");
    const harnessStart = old.indexOf("## Harness adapters (v1-B)");
    const examplesStart = old.indexOf("## Examples");
    const knownStart = old.indexOf("## Known limit: the approval gate is not adversary-proof");
    const devStart = old.indexOf("## Dev");

    const pipelineToRelease = old.slice(pipelineStart, harnessStart);
    const harness = old.slice(harnessStart, examplesStart);
    const known = old.slice(knownStart, devStart);

    for (const block of [pipelineToRelease, harness, known]) {
      for (const line of block.split("\n").map((l) => l.trimEnd())) {
        if (!line.trim()) continue;
        expect(ref).toContain(line);
      }
    }
  });

  test("AC-3 MIT license files and package metadata", () => {
    const license = read(LICENSE);
    expect(license.split("\n")[0]).toBe("MIT License");
    expect(license).toContain("Copyright (c) 2026 Michael Lancaster");

    const pkg = JSON.parse(read(join(ROOT, "package.json"))) as { license?: string };
    expect(pkg.license).toBe("MIT");
  });

  test("AC-4 no <repo-url> placeholder", () => {
    const docs = readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => join(ROOT, "docs", f));
    for (const file of [README, CONTRIBUTING, ...docs]) {
      expect(read(file)).not.toContain("<repo-url>");
    }
  });

  test("AC-5 local links resolve", () => {
    const files = [README, CONTRIBUTING, SECURITY, REFERENCE];
    const linkRe = /\]\(([^)]+)\)/g;

    for (const file of files) {
      const body = read(file);
      for (const m of body.matchAll(linkRe)) {
        const raw = m[1] ?? "";
        if (!raw || raw.startsWith("http") || raw.startsWith("#") || raw.startsWith("mailto:")) continue;
        const noAnchor = raw.split("#")[0] ?? "";
        if (!noAnchor) continue;
        const target = resolve(join(file, ".."), noAnchor);
        expect(existsSync(target)).toBe(true);
      }
    }
  });

  test("AC-6 preset names and adapter links", () => {
    const md = read(README);
    const rows = [
      ["Pi", "adapters/pi.yaml"],
      ["Antigravity", "adapters/antigravity.yaml"],
      ["Claude Code", "adapters/claude-code.yaml"],
      ["Codex", "adapters/codex.yaml"],
    ] as const;

    for (const [name, path] of rows) {
      expect(md).toContain(`| ${name} | [${path}](${path}) |`);
      expect(existsSync(join(ROOT, path))).toBe(true);
    }
  });

  test("AC-8 quick start has AI prompt and keeps first sh block", () => {
    const md = read(README);
    const i = md.indexOf("## Quick start");
    expect(i).toBeGreaterThanOrEqual(0);
    const quick = md.slice(i, md.indexOf("## Bring your own agents"));
    expect(quick).toContain("```text\nRead https://everythingfactory.io/install.md and follow it to set up Everything Factory Kit for me.\n```");
    const firstSh = quick.match(/```sh\n([\s\S]*?)```/);
    expect(firstSh?.[1] ?? "").toContain("git clone https://github.com/weblancaster/Everything-Factory-Kit.git");
  });

  test("AC-7 copy register", () => {
    const files = [README, CONTRIBUTING, SECURITY, join(ROOT, "docs", "getting-started.md"), REFERENCE];
    const banned = /\b(revolutionary|magic|10x|seamless|effortless)\b/i;
    const modelClaim = /\b(runs?|chooses?)\s+(an?\s+)?model\b/i;

    for (const file of files) {
      const body = read(file);
      expect(body).not.toMatch(banned);
      expect(body).not.toMatch(modelClaim);
    }
  });
});
