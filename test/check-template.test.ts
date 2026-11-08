import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, mkCtx } from "./helpers";
import { readEvents } from "../src/events";

const ROOT = join(import.meta.dir, "..");
const CHECK_TEMPLATE = join(ROOT, "templates", "check-nonempty.ts");

describe("check template", () => {
  test("AC-1: no-arg script uses EFK_ARTIFACTS_DIR and reports one-line failure reasons", async () => {
    const r = await cli(mkCtx(), "guide", "--check-template");
    expect(r.code).toBe(0);
    expect(r.out).toBe(readFileSync(CHECK_TEMPLATE, "utf8"));

    const dir = mkdtempSync(join(tmpdir(), "efk-check-template-"));
    try {
      const script = join(dir, "check-nonempty.ts");
      writeFileSync(script, r.out);

      const envWithoutArtifacts = { ...process.env };
      delete envWithoutArtifacts.EFK_ARTIFACTS_DIR;
      const missingEnv = spawnSync("bun", [script], { encoding: "utf8", env: envWithoutArtifacts });
      expect(missingEnv.status).toBe(1);
      expect(missingEnv.stderr.trim()).toBe("missing EFK_ARTIFACTS_DIR");

      const missingDir = spawnSync("bun", [script], { encoding: "utf8", env: { ...process.env, EFK_ARTIFACTS_DIR: join(dir, "nope") } });
      expect(missingDir.status).toBe(1);
      expect(missingDir.stderr.trim()).toBe("missing artifacts dir");

      const artifacts = join(dir, "artifacts");
      mkdirSync(join(artifacts, "nested"), { recursive: true });
      writeFileSync(join(artifacts, "nested", "empty.txt"), "");
      const allEmpty = spawnSync("bun", [script], { encoding: "utf8", env: { ...process.env, EFK_ARTIFACTS_DIR: artifacts } });
      expect(allEmpty.status).toBe(1);
      expect(allEmpty.stderr.trim()).toBe("all artifacts are empty");

      writeFileSync(join(artifacts, "nested", "full.txt"), "x");
      const pass = spawnSync("bun", [script], { encoding: "utf8", env: { ...process.env, EFK_ARTIFACTS_DIR: artifacts } });
      expect(pass.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AC-2: real verify passes/fails from non-empty vs empty artifact", async () => {
    const runAttempt = async (artifactContents: string) => {
      const ctx = mkCtx();
      const draftDir = join(ctx.root, "draft");
      mkdirSync(join(draftDir, "checks"), { recursive: true });
      const template = (await cli(ctx, "guide", "--check-template")).out;
      writeFileSync(join(draftDir, "checks", "check-nonempty.ts"), template);
      writeFileSync(
        join(draftDir, "draft.json"),
        JSON.stringify({
          name: "check-template-test",
          roles: [
            { id: "tech-lead", stage: "PLAN" },
            { id: "engineer", stage: "PRODUCE" },
            { id: "reviewer", stage: "VERIFY" },
            { id: "releaser", stage: "RELEASE" },
          ],
          checks: [
            { id: "artifact-nonempty", kind: "script", command: "bun .factory/checks/check-nonempty.ts", timeout_sec: 20, file: "checks/check-nonempty.ts" },
          ],
          release: { command: "true" },
        }),
      );

      const draftPath = join(draftDir, "draft.json");
      expect((await cli(ctx, "validate", draftPath)).code).toBe(0);
      expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

      const planPath = join(ctx.root, "plan.yaml");
      writeFileSync(
        planPath,
        [
          "id: p1",
          "tier: AUTO",
          "tasks:",
          "  - id: build",
          "    role: engineer",
          "    checks: [artifact-nonempty]",
          "    rubric:",
          '      - { id: R1, criterion: "artifact check evaluated" }',
          "",
        ].join("\n"),
      );

      expect((await cli(ctx, "plan", "add", planPath)).code).toBe(0);
      expect((await cli(ctx, "approve", "p1")).code).toBe(0);

      const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
      const artifact = `.factory/artifacts/${n.run_id}/artifact.txt`;
      const artifactPath = join(ctx.root, artifact);
      mkdirSync(join(ctx.root, ".factory", "artifacts", n.run_id), { recursive: true });
      writeFileSync(artifactPath, artifactContents);
      writeFileSync(
        join(ctx.root, ".factory", "runs", n.run_id, "result.json"),
        JSON.stringify({ summary: "built", artifacts: [artifact] }),
      );
      expect((await cli(ctx, "submit", n.run_id)).code).toBe(0);

      const verdictPath = join(ctx.root, "verdict.json");
      writeFileSync(verdictPath, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "artifact.txt" }] }));
      const verify = await cli(ctx, "verify", n.run_id, "--verdict", verdictPath);
      const pass = (JSON.parse(verify.out) as { pass: boolean }).pass;
      const details = JSON.parse(readFileSync(join(ctx.root, ".factory", "runs", n.run_id, "verdict.json"), "utf8")) as {
        l1: { id: string; code: number }[];
      };
      return { pass, details, events: readEvents(ctx) };
    };

    const ok = await runAttempt("non-empty");
    expect(ok.pass).toBe(true);
    expect(ok.events.some((e) => e.event === "verified_pass")).toBe(true);

    const fail = await runAttempt("");
    expect(fail.pass).toBe(false);
    expect(fail.details.l1[0]?.id).toBe("artifact-nonempty");
    expect(fail.details.l1[0]?.code).toBe(1);
    expect(fail.events.some((e) => e.event === "verified_fail")).toBe(true);
  });
});
