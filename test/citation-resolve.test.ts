import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, draft, mkCtx, writePlan } from "./helpers";

type Mode = "free" | "artifact";

async function setupRun(mode: Mode) {
  const ctx = mkCtx();
  const draftPath = draft(ctx, (d) => {
    if (mode === "artifact") d.verify = { citations: "artifact" };
  });
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);

  const nextOut = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const run = nextOut.run_id;

  const artDir = join(ctx.root, ".factory", "artifacts", run);
  mkdirSync(artDir, { recursive: true });
  writeFileSync(join(artDir, "test-report.json"), JSON.stringify({ passed: 1, failed: 0 }));
  writeFileSync(join(artDir, "patch.diff"), "+++ b/src/a.ts\n");

  return { ctx, run };
}

async function submitRun(ctx: ReturnType<typeof mkCtx>, run: string, extraArtifacts: string[]) {
  writeFileSync(
    join(ctx.root, ".factory", "runs", run, "result.json"),
    JSON.stringify({
      summary: "done",
      artifacts: [
        `.factory/artifacts/${run}/test-report.json`,
        `.factory/artifacts/${run}/patch.diff`,
        ...extraArtifacts,
      ],
    }),
  );
  expect((await cli(ctx, "submit", run)).code).toBe(0);
}

async function verifyOnce(ctx: ReturnType<typeof mkCtx>, run: string, citation: string) {
  const verdictFile = join(ctx.root, "verdict.json");
  writeFileSync(verdictFile, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation }] }));
  expect((await cli(ctx, "verify", run, "--verdict", verdictFile)).code).toBe(0);
  return JSON.parse(readFileSync(join(ctx.root, ".factory", "runs", run, "verdict.json"), "utf8")) as {
    pass: boolean;
    l2: Array<{ id: string; score: number; citation: string; citation_unresolved?: boolean }>;
  };
}

describe("citation resolution", () => {
  test("AC-15 free mode unchanged: citation outside artifacts still counts", async () => {
    const { ctx, run } = await setupRun("free");
    await submitRun(ctx, run, []);

    const verdict = await verifyOnce(ctx, run, "src/x.ts:1");
    expect(verdict.pass).toBe(true);
    expect(verdict.l2[0]?.score).toBe(1);
    expect(verdict.l2[0]?.citation_unresolved).toBeUndefined();
  });

  test("AC-16 artifact mode resolves listed file + valid line", async () => {
    const { ctx, run } = await setupRun("artifact");
    mkdirSync(join(ctx.root, "out"), { recursive: true });
    writeFileSync(join(ctx.root, "out", "post.md"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
    await submitRun(ctx, run, ["out/post.md"]);

    const verdict = await verifyOnce(ctx, run, "out/post.md:3");
    expect(verdict.pass).toBe(true);
    expect(verdict.l2[0]?.score).toBe(1);
  });

  test("AC-16 artifact mode: out-of-range line -> score 0 + citation_unresolved", async () => {
    const { ctx, run } = await setupRun("artifact");
    mkdirSync(join(ctx.root, "out"), { recursive: true });
    writeFileSync(join(ctx.root, "out", "post.md"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
    await submitRun(ctx, run, ["out/post.md"]);

    const verdict = await verifyOnce(ctx, run, "out/post.md:99");
    expect(verdict.pass).toBe(false);
    expect(verdict.l2[0]?.score).toBe(0);
    expect(verdict.l2[0]?.citation_unresolved).toBe(true);
  });

  test("AC-16 artifact mode: unlisted path -> score 0 + citation_unresolved", async () => {
    const { ctx, run } = await setupRun("artifact");
    mkdirSync(join(ctx.root, "out"), { recursive: true });
    writeFileSync(join(ctx.root, "out", "post.md"), "1\n2\n3\n");
    await submitRun(ctx, run, []);

    const verdict = await verifyOnce(ctx, run, "out/post.md:1");
    expect(verdict.pass).toBe(false);
    expect(verdict.l2[0]?.score).toBe(0);
    expect(verdict.l2[0]?.citation_unresolved).toBe(true);
  });

  test("AC-16 artifact mode: free text -> score 0 + citation_unresolved", async () => {
    const { ctx, run } = await setupRun("artifact");
    mkdirSync(join(ctx.root, "out"), { recursive: true });
    writeFileSync(join(ctx.root, "out", "post.md"), "1\n2\n3\n");
    await submitRun(ctx, run, ["out/post.md"]);

    const verdict = await verifyOnce(ctx, run, "looks good to me");
    expect(verdict.pass).toBe(false);
    expect(verdict.l2[0]?.score).toBe(0);
    expect(verdict.l2[0]?.citation_unresolved).toBe(true);
  });

  test("AC-23 verifier capsule in artifact mode states citation rule and lists citable paths; free mode includes neither", async () => {
    const artifactMode = await setupRun("artifact");
    mkdirSync(join(artifactMode.ctx.root, "out", "nested"), { recursive: true });
    writeFileSync(join(artifactMode.ctx.root, "out", "post.md"), "a\n");
    writeFileSync(join(artifactMode.ctx.root, "out", "nested", "refs.md"), "b\n");
    await submitRun(artifactMode.ctx, artifactMode.run, ["out"]);

    const artNext = JSON.parse((await cli(artifactMode.ctx, "next", "--role", "reviewer", "--json")).out) as { capsule: string };
    const artifactCapsule = readFileSync(join(artifactMode.ctx.root, artNext.capsule), "utf8");
    expect(artifactCapsule).toContain("## Citation rule (artifact mode)");
    expect(artifactCapsule).toContain("## Citable artifact paths");
    expect(artifactCapsule).toContain("- out/post.md");
    expect(artifactCapsule).toContain("- out/nested/refs.md");

    const freeMode = await setupRun("free");
    await submitRun(freeMode.ctx, freeMode.run, []);

    const freeNext = JSON.parse((await cli(freeMode.ctx, "next", "--role", "reviewer", "--json")).out) as { capsule: string };
    const freeCapsule = readFileSync(join(freeMode.ctx.root, freeNext.capsule), "utf8");
    expect(freeCapsule).not.toContain("## Citation rule (artifact mode)");
    expect(freeCapsule).not.toContain("## Citable artifact paths");
  });

  test("AC-18-T4 docs reference verify.citations and citation_unresolved", () => {
    const ref = readFileSync("docs/reference.md", "utf8");
    expect(ref).toContain("verify.citations");
    expect(ref).toContain("citation_unresolved");
    expect(ref).toContain("<path>[:<line>[-<line>]]");
  });
});
