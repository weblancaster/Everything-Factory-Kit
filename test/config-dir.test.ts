import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apply, computeDraftHash } from "../src/commands/apply";
import { loadConfig } from "../src/config";
import { configFile } from "../src/ctx";
import { EfkError } from "../src/errors";
import { cli, echoPhrase, errCode, fakePrompter, mkCtx } from "./helpers";

const draftYaml = (name = "sample") => `name: ${name}
index: |
  # ${name}
roles:
  - { id: tech-lead, stage: PLAN }
  - { id: engineer, stage: PRODUCE }
  - { id: reviewer, stage: VERIFY }
  - { id: releaser, stage: RELEASE }
checks:
  - { id: c, kind: script, command: "bun .factory/checks/c.ts", timeout_sec: 20, file: checks/c.ts }
budgets: { claim_ttl_sec: 3600 }
tiers:
  rules: []
release: { command: "echo old" }
`;

describe("config dir defaults", () => {
  test("AC-1 init --from copies draft and referenced files into .factory/config", async () => {
    const ctx = mkCtx();
    const srcDir = join(ctx.root, "src-draft");
    mkdirSync(join(srcDir, "checks"), { recursive: true });
    const draftPath = join(srcDir, "draft.yaml");
    const draft = draftYaml("copied");
    const check = "console.log('ok from c');\n";
    writeFileSync(draftPath, draft);
    writeFileSync(join(srcDir, "checks", "c.ts"), check);

    const r = await cli(ctx, "init", "--from", draftPath);
    expect(r.code).toBe(0);
    expect(readFileSync(join(ctx.root, ".factory", "config", "factory.yaml"), "utf8")).toBe(draft);
    expect(readFileSync(join(ctx.root, ".factory", "config", "checks", "c.ts"), "utf8")).toBe(check);
    expect(existsSync(join(ctx.root, ".factory", "efk.yaml"))).toBe(true);
  });

  test("AC-2 init with no flags builds state from .factory/config", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory", "config", "checks"), { recursive: true });
    writeFileSync(configFile(ctx), draftYaml("default-init"));
    writeFileSync(join(ctx.root, ".factory", "config", "checks", "c.ts"), "console.log('ok');\n");

    const r = await cli(ctx, "init");
    expect(r.code).toBe(0);
    expect(existsSync(join(ctx.root, ".factory", "efk.yaml"))).toBe(true);
    expect(existsSync(join(ctx.root, ".factory", "events.jsonl"))).toBe(true);
    expect(existsSync(join(ctx.root, ".factory", "board.json"))).toBe(true);
  });

  test("AC-3 init with no config and no --from is USAGE", async () => {
    const ctx = mkCtx();
    const r = await cli(ctx, "init");
    expect(r.code).toBe(1);
    expect(errCode(r)).toBe("USAGE");
    const parsed = JSON.parse(r.err) as { remediation: string };
    expect(parsed.remediation).toContain("efk init --from <draft>");
    expect(parsed.remediation).toContain(".factory/config/factory.yaml");
  });

  test("AC-4 apply defaults to .factory/config/factory.yaml", async () => {
    const ctx = mkCtx({ prompter: fakePrompter(() => "", false) });
    mkdirSync(join(ctx.root, "checks"), { recursive: true });
    const seedDraft = join(ctx.root, "draft.yaml");
    writeFileSync(seedDraft, draftYaml("before-apply"));
    writeFileSync(join(ctx.root, "checks", "c.ts"), "console.log('ok');\n");
    expect((await cli(ctx, "init", "--from", seedDraft)).code).toBe(0);

    const cfgPath = configFile(ctx);
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace("echo old", "echo new"));
    const before = readFileSync(join(ctx.root, ".factory", "efk.yaml"), "utf8");

    const preview = await apply(ctx);
    const token = computeDraftHash(cfgPath).token;
    expect(preview.confirm).toBe(token);

    ctx.prompter = fakePrompter(echoPhrase, true);
    const r = await cli(ctx, "apply", "--confirm", token);
    expect(r.code).toBe(0);
    const after = readFileSync(join(ctx.root, ".factory", "efk.yaml"), "utf8");
    expect(after).toContain("echo new");
    expect(after).not.toBe(before);
  });

  test("AC-5 unapplied config edits do not change loaded config", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, "checks"), { recursive: true });
    const seedDraft = join(ctx.root, "draft.yaml");
    writeFileSync(seedDraft, draftYaml("before-unapplied-edit"));
    writeFileSync(join(ctx.root, "checks", "c.ts"), "console.log('ok');\n");
    expect((await cli(ctx, "init", "--from", seedDraft)).code).toBe(0);

    const before = JSON.stringify(loadConfig(ctx));
    writeFileSync(configFile(ctx), readFileSync(configFile(ctx), "utf8").replace("echo old", "echo changed"));
    const after = JSON.stringify(loadConfig(ctx));
    expect(after).toBe(before);
  });

  test("AC-7 validate defaults to .factory/config/factory.yaml", async () => {
    const ctx = mkCtx();
    mkdirSync(join(ctx.root, ".factory", "config", "checks"), { recursive: true });
    writeFileSync(configFile(ctx), draftYaml("validate-default"));
    writeFileSync(join(ctx.root, ".factory", "config", "checks", "c.ts"), "console.log('ok');\n");

    expect((await cli(ctx, "validate")).code).toBe(0);

    writeFileSync(configFile(ctx), "name: [\n");
    const bad = await cli(ctx, "validate");
    expect(bad.code).toBe(1);
    expect(errCode(bad)).toBe("YAML_INVALID");
  });

  test("AC-8 init --example writes into .factory/config", async () => {
    const ctx = mkCtx();
    const r = await cli(ctx, "init", "--example", "software");
    expect(r.code).toBe(0);
    expect(existsSync(join(ctx.root, ".factory", "config", "factory.yaml"))).toBe(true);
    expect(existsSync(join(ctx.root, ".factory", "config", "checks", "tests-pass.ts"))).toBe(true);
    expect(existsSync(join(ctx.root, "factory.yaml"))).toBe(false);
    expect(existsSync(join(ctx.root, "checks"))).toBe(false);
  });

  test("AC-9 not-initialized remediation names config dir", () => {
    const ctx = mkCtx();
    try {
      loadConfig(ctx);
      throw new Error("expected NOT_INITIALIZED");
    } catch (e) {
      expect(e instanceof EfkError).toBe(true);
      const err = e as EfkError;
      expect(err.code).toBe("NOT_INITIALIZED");
      expect(err.remediation).toContain(".factory/config/factory.yaml");
    }
  });

  test("AC-10 docs name .factory/config", () => {
    const readme = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
    const gettingStarted = readFileSync(join(import.meta.dir, "../docs/getting-started.md"), "utf8");
    expect(readme).toContain(".factory/config/factory.yaml");
    expect(gettingStarted).toContain(".factory/config/factory.yaml");
  });
});
