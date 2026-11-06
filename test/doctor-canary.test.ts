import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, FIXTURES, mkCtx } from "./helpers";

type Obj = Record<string, unknown>;
const writer = (d: Obj) => (d.roles as Obj[]).find((r) => r.id === "writer") as Obj;

async function socialFactory(worker: string) {
  const ctx = mkCtx();
  const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
  d.adapters = { stub: { mode: "run", worker_cmd: worker } };
  writer(d).adapter = "stub";
  const dir = join(ctx.root, "draft");
  mkdirSync(dir, { recursive: true });
  cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
  writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
  expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);
  await cli(ctx, "plan", "add", join(FIXTURES, "social-plan.yaml"));
  expect((await cli(ctx, "approve", "s1")).code).toBe(0);
  return ctx;
}

describe("doctor canary pr.json wiring", () => {
  test("canary writes pr.json with branch so review-style worker passes", async () => {
    const ctx = await socialFactory(
      `grep -Eq '"branch"[[:space:]]*:[[:space:]]*"[^"]+"' {artifacts_dir}/pr.json || exit 9; printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json`,
    );
    const r = await cli(ctx, "doctor", "--canary", "--adapter", "stub");
    expect(r.code).toBe(0);
    expect(r.out).toContain('"canary":"pass"');
  });

  test("canary still passes for worker that ignores pr.json", async () => {
    const ctx = await socialFactory(
      `printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json`,
    );
    const r = await cli(ctx, "doctor", "--canary", "--adapter", "stub");
    expect(r.code).toBe(0);
    expect(r.out).toContain('"canary":"pass"');
  });
});
