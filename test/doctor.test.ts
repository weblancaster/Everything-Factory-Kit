import { describe, expect, test } from "bun:test";
import { cli, draft, mkCtx } from "./helpers";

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
});
