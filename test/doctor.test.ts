import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { installHarness, type HarnessAdapter } from "../src/harness/install";
import { cli, draft, mkCtx } from "./helpers";

const driftAdapter: HarnessAdapter = {
  id: "drift",
  capabilities: () => ["model_env"],
  integrations: [
    {
      id: "doc",
      capability: "board",
      files: () => [{ path: "docs/drift.md", content: "expected" }],
    },
  ],
};

describe("doctor skills audit config", () => {
  test("AC-3: doctor --json reports skills_audit configured when skills.audit_cmd is set", async () => {
    const ctx = mkCtx();
    const d = draft(ctx, (cfg) => {
      cfg.skills = {
        audit_cmd: "pi -p --no-tools --no-session --model {model}",
        audit_model: "gpt-5",
      };
    });
    expect((await cli(ctx, "init", "--from", d)).code).toBe(0);
    const r = await cli(ctx, "doctor", "--json");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { skills_audit?: string };
    expect(j.skills_audit).toBe("configured");
  });

  test("AC-3: doctor --json reports skills_audit not configured when skills.audit_cmd is unset", async () => {
    const ctx = mkCtx();
    const d = draft(ctx);
    expect((await cli(ctx, "init", "--from", d)).code).toBe(0);
    const r = await cli(ctx, "doctor", "--json");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { skills_audit?: string };
    expect(j.skills_audit).toBe("not configured");
  });

  test("AC-10 drift reported: doctor warns HARNESS_INTEGRATION_DRIFT after installed file changes", async () => {
    const ctx = mkCtx();
    const d = draft(ctx);
    expect((await cli(ctx, "init", "--from", d)).code).toBe(0);

    installHarness(ctx.root, { harness: "drift", adapters: [driftAdapter] });
    writeFileSync(join(ctx.root, "docs/drift.md"), "changed by user\n");

    const out = await cli(ctx, "doctor", "--json");
    expect(out.code).toBe(0);
    const json = JSON.parse(out.out) as { findings: { code: string }[] };
    expect(json.findings.some((f) => f.code === "HARNESS_INTEGRATION_DRIFT")).toBe(true);
  });
});
