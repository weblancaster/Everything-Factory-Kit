import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { EfkError } from "../src/errors";
import { renderAgentsMd } from "../src/render";
import { cli, mkCtx } from "./helpers";

const REPO = join(import.meta.dir, "..");
const CONFIG_DIR = join(REPO, ".factory", "config");
const CONFIG_FILE = join(CONFIG_DIR, "factory.yaml");
const PR_GATES = join(CONFIG_DIR, "checks", "pr-gates.ts");

const tmp = (prefix: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
const sh = (cmd: string[], cwd: string) => Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });

describe("config-dir dogfood", () => {
  test("AC-1: repo factory config lives in .factory/config", () => {
    expect(existsSync(CONFIG_FILE)).toBe(true);
    expect(existsSync(PR_GATES)).toBe(true);
    expect(existsSync(join(REPO, "factory", "draft.yaml"))).toBe(false);
    expect(existsSync(join(REPO, "factory", "checks", "pr-gates.ts"))).toBe(false);
    expect(existsSync(join(REPO, "scripts", "factory-sync.sh"))).toBe(false);
  });

  test("AC-2: moved config text names .factory/config source and narrowed rules", () => {
    const text = readFileSync(CONFIG_FILE, "utf8");
    expect(text).toContain("Source of truth for this factory: `.factory/config/factory.yaml`. Change it, merge, then run `efk apply` in the main checkout.");
    expect(text).toContain("Never edit `.factory/` by hand outside `.factory/config/`.");
    expect(text).not.toContain("factory/draft.yaml");
    expect(text).not.toContain("factory-sync");
  });

  test("AC-3: gitignore tracks .factory/config only", () => {
    const dir = tmp("efk-ignore-");
    sh(["git", "init", "-q"], dir);
    mkdirSync(join(dir, ".factory", "config"), { recursive: true });
    mkdirSync(join(dir, ".factory", "runs", "x"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), readFileSync(join(REPO, ".gitignore"), "utf8"));
    writeFileSync(join(dir, ".factory", "config", "factory.yaml"), "name: x\nroles: []\nchecks: []\ntiers: { rules: [] }\nrelease: {}\n");
    writeFileSync(join(dir, ".factory", "efk.yaml"), "x");
    writeFileSync(join(dir, ".factory", "board.json"), "x");
    writeFileSync(join(dir, ".factory", "runs", "x", "log"), "x");

    expect(sh(["git", "check-ignore", ".factory/config/factory.yaml"], dir).exitCode).toBe(1);
    expect(sh(["git", "check-ignore", ".factory/efk.yaml"], dir).exitCode).toBe(0);
    expect(sh(["git", "check-ignore", ".factory/board.json"], dir).exitCode).toBe(0);
    expect(sh(["git", "check-ignore", ".factory/runs/x/log"], dir).exitCode).toBe(0);
  });

  test("AC-4: validate defaults to repo .factory/config", async () => {
    const ctx = mkCtx({ root: REPO });
    const r = await cli(ctx, "validate");
    expect(r.code).toBe(0);
  });

  test("AC-5: init from repo .factory/config builds the factory", async () => {
    const ctx = mkCtx();
    cpSync(CONFIG_DIR, join(ctx.root, ".factory", "config"), { recursive: true });
    const r = await cli(ctx, "init");
    expect(r.code).toBe(0);

    const efk = JSON.parse(readFileSync(join(ctx.root, ".factory", "efk.yaml"), "utf8")) as {
      checks?: { id?: string; command?: string; file?: string }[];
    };
    const prGates = efk.checks?.find((c) => c.id === "pr-gates");
    expect(prGates?.command).toBe("bun .factory/checks/pr-gates.ts");
    expect(prGates?.file).toBe(".factory/checks/pr-gates.ts");
    expect(existsSync(join(ctx.root, ".factory", "checks", "pr-gates.ts"))).toBe(true);
  });

  test("AC-6: FACTORY.md and AGENTS.md name .factory/config", async () => {
    const factoryMd = readFileSync(join(REPO, "FACTORY.md"), "utf8");
    const agentsMd = readFileSync(join(REPO, "AGENTS.md"), "utf8");

    expect(factoryMd).toContain("Source of truth for this factory: `.factory/config/factory.yaml`");
    expect(agentsMd).toContain("Source of truth for this factory: `.factory/config/factory.yaml`");
    expect(factoryMd).not.toContain("factory/draft.yaml");
    expect(agentsMd).not.toContain("factory/draft.yaml");
    expect(factoryMd).not.toContain("factory-sync");
    expect(agentsMd).not.toContain("factory-sync");
    expect(agentsMd).toContain("except the editable config in `.factory/config/`");
    expect(agentsMd).toContain("by hand outside `.factory/config/`");

    const chat = renderAgentsMd("# x\n", "chat", true);
    const tty = renderAgentsMd("# x\n", "tty", true);
    expect(chat).toContain("except the editable config in `.factory/config/`.");
    expect(tty).toContain("except the editable config in `.factory/config/`.");

    const ctx = mkCtx();
    cpSync(CONFIG_DIR, join(ctx.root, ".factory", "config"), { recursive: true });
    writeFileSync(join(ctx.root, "FACTORY.md"), factoryMd);
    expect((await cli(ctx, "init")).code).toBe(0);
    expect((await cli(ctx, "render")).code).toBe(0);
    const rendered = readFileSync(join(ctx.root, "AGENTS.md"), "utf8");
    expect(rendered).toContain("except the editable config in `.factory/config/`.");
  });

  test("AC-7: docs name .factory/config, not draft.yaml", () => {
    for (const rel of ["docs/dogfood.md", "adapters/README.md", "README.md", "docs/reference.md", "docs/getting-started.md"] as const) {
      const text = readFileSync(join(REPO, rel), "utf8");
      expect(text).not.toContain("factory/draft.yaml");
      expect(text).not.toContain("factory-sync");
    }
    const dogfood = readFileSync(join(REPO, "docs", "dogfood.md"), "utf8");
    expect(dogfood).toContain(".factory/config/factory.yaml");
    expect(dogfood).toContain("efk apply");
  });

  test("AC-8: lint and typecheck cover moved pr-gates", () => {
    const pkg = readFileSync(join(REPO, "package.json"), "utf8");
    const tsconfig = readFileSync(join(REPO, "tsconfig.json"), "utf8");
    expect(pkg).toContain(".factory/config/checks/pr-gates.ts");
    expect(pkg).not.toContain("factory/checks/pr-gates.ts");
    expect(tsconfig).toContain(".factory/config/checks/pr-gates.ts");
    expect(tsconfig).not.toContain("factory/checks/pr-gates.ts");
  });

  test("AC-9: unit pr-gates tests use .factory/config/checks/pr-gates.ts", () => {
    const unit = readFileSync(join(REPO, "test", "unit.test.ts"), "utf8");
    expect(unit).toContain("../.factory/config/checks/pr-gates.ts");
    expect(unit).not.toContain("../factory/checks/pr-gates.ts");
  });

  test("AC-10: tracked config alone is not an initialized factory", () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory", "config"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "config", "factory.yaml"), readFileSync(CONFIG_FILE, "utf8"));

    try {
      loadConfig(ctx);
      throw new Error("expected NOT_INITIALIZED");
    } catch (e) {
      expect(e instanceof EfkError).toBe(true);
      expect((e as EfkError).code).toBe("NOT_INITIALIZED");
    }
  });

  test("AC-11: CI workflow still runs lint, typecheck, and test", () => {
    const ci = readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("bun run lint");
    expect(ci).toContain("bun run typecheck");
    expect(ci).toContain("bun test");
  });
});
