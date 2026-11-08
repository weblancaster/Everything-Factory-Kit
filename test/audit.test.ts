import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OVERSIZE_BYTES, auditFactory, auditText } from "../src/audit";
import { cli, env, mkCtx } from "./helpers";

describe("auditText", () => {
  test("AC-3: flags legacy thinking rituals", () => {
    const f = auditText("roles/x.md", "Think step by step.\nDouble-check your work.\nBe maximally thorough.");
    expect(f.map((x) => x.code)).toEqual(["RITUAL", "RITUAL", "RITUAL"]);
    expect(f[0]).toMatchObject({ file: "roles/x.md", line: 1 });
  });

  test("AC-3: ignores ritual lines inside fenced code blocks", () => {
    const f = auditText("a.md", "```\nThink step by step.\n```\nWrite result.json.\n");
    expect(f).toEqual([]);
  });

  test("AC-4: flags duplicate instruction lines", () => {
    const f = auditText("a.md", "Never run efk submit.\nok\nNever run efk submit.");
    expect(f).toEqual([{ file: "a.md", line: 3, code: "DUPLICATE", text: "Never run efk submit." }]);
  });

  test("AC-5: flags always/never contradictions on the same object", () => {
    const f = auditText("a.md", "Always open a draft PR.\nNever open a draft PR.");
    expect(f.some((x) => x.code === "CONTRADICTION" && x.line === 2)).toBe(true);
  });

  test("AC-6: flags oversize text and clean text has no findings", () => {
    expect(auditText("a.md", "x".repeat(OVERSIZE_BYTES + 1)).some((x) => x.code === "OVERSIZE")).toBe(true);
    expect(auditText("a.md", "Write result.json, then stop.")).toEqual([]);
  });
});

describe("audit module and CLI", () => {
  test("AC-1: env fixture is shared from helpers", () => {
    expect(env(1, "claimed").seq).toBe(1);
  });

  test("AC-2: .gitignore contains .hermes/", () => {
    const gitignore = readFileSync(join(import.meta.dir, "..", ".gitignore"), "utf8");
    expect(gitignore.split("\n").some((line) => line.trim() === ".hermes/")).toBe(true);
  });

  test("AC-7: auditFactory audits FACTORY.md, role prompts, and plan task descriptions", () => {
    const ctx = mkCtx();
    writeFileSync(join(ctx.root, "FACTORY.md"), "Think step by step.\n");
    mkdirSync(join(ctx.root, ".factory", "roles"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "roles", "engineer.md"), "Double-check your work.\n");
    mkdirSync(join(ctx.root, ".factory", "plans"), { recursive: true });
    writeFileSync(join(ctx.root, ".factory", "plans", "p.yaml"), "id: p\ntasks:\n  - id: build\n    description: Think carefully.\n");
    writeFileSync(join(ctx.root, ".factory", "plans", "bad.yaml"), "tasks: [\n");

    const findings = auditFactory(ctx);
    expect(findings.some((x) => x.file === "FACTORY.md" && x.code === "RITUAL")).toBe(true);
    expect(findings.some((x) => x.file === ".factory/roles/engineer.md" && x.code === "RITUAL")).toBe(true);
    expect(findings.some((x) => x.file === ".factory/plans/p.yaml#build" && x.code === "RITUAL")).toBe(true);
  });

  test("AC-8: efk audit returns findings JSON with ok false", async () => {
    const ctx = mkCtx();
    writeFileSync(join(ctx.root, "FACTORY.md"), "Think step by step.\n");

    const r = await cli(ctx, "audit");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { ok: boolean; findings: Array<{ code: string }> };
    expect(j.ok).toBe(false);
    expect(j.findings[0]?.code).toBe("RITUAL");
  });

  test("AC-8: efk audit returns ok true for clean content", async () => {
    const ctx = mkCtx();
    writeFileSync(join(ctx.root, "FACTORY.md"), "Write result.json, then stop.\n");

    const r = await cli(ctx, "audit");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { ok: boolean; findings: unknown[] };
    expect(j.ok).toBe(true);
    expect(j.findings).toEqual([]);
  });

  test("AC-9: gates", () => {
    expect(typeof auditText).toBe("function");
    expect(typeof auditFactory).toBe("function");
    expect(typeof OVERSIZE_BYTES).toBe("number");
  });
});
