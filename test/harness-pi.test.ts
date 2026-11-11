import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli, mkCtx } from "./helpers";

const ROOT = join(import.meta.dir, "..");

function readFixture(name: string): Record<string, string> {
  return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "harness", "pi", name), "utf8")) as Record<string, string>;
}

function readAdaptersReadme(): string {
  return readFileSync(join(ROOT, "adapters", "README.md"), "utf8");
}

function readModelFamilySource(): string {
  return readFileSync(join(ROOT, "src", "model-family.ts"), "utf8");
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("pi harness adapter", () => {
  test("H-1: fixture env -> efk harness --json detects pi with source env; empty env is not pi", async () => {
    const fixture = readFixture("env.json");
    await withEnv({ EFK_HARNESS_ADAPTER: undefined, PI_MODEL: fixture.PI_MODEL, PI_CODING_AGENT: undefined, AI_AGENT: undefined }, async () => {
      const out = await cli(mkCtx(), "harness", "--json");
      expect(out.code).toBe(0);
      const body = JSON.parse(out.out) as { id: string; source: string };
      expect(body.id).toBe("pi");
      expect(body.source).toBe("env");
    });

    const emptyFixture = readFixture("empty.json");
    expect(Object.keys(emptyFixture)).toHaveLength(0);
    await withEnv({ EFK_HARNESS_ADAPTER: undefined, PI_MODEL: undefined, PI_CODING_AGENT: undefined, AI_AGENT: undefined }, async () => {
      const out = await cli(mkCtx(), "harness", "--json");
      expect(out.code).toBe(0);
      const body = JSON.parse(out.out) as { id: string };
      expect(body.id).not.toBe("pi");
    });
  });

  test("H-3: EFK_HARNESS_ADAPTER=pi reports model_env capability only, harness install --dry-run lists zero files, and PI_MODEL fallback remains in src/model-family.ts", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "pi", PI_MODEL: undefined, PI_CODING_AGENT: undefined, AI_AGENT: undefined }, async () => {
      const out = await cli(mkCtx(), "harness", "--json");
      expect(out.code).toBe(0);
      const body = JSON.parse(out.out) as { id: string; source: string; capabilities: string[]; integrations: unknown[] };
      expect(body.id).toBe("pi");
      expect(body.source).toBe("override");
      expect(body.capabilities).toEqual(["model_env"]);
      expect(body.integrations).toEqual([]);

      const dryRun = await cli(mkCtx(), "harness", "install", "--dry-run", "--harness", "pi");
      expect(dryRun.code).toBe(0);
      const dryRunBody = JSON.parse(dryRun.out) as { harness: string; dry_run: boolean; files: unknown[] };
      expect(dryRunBody.harness).toBe("pi");
      expect(dryRunBody.dry_run).toBe(true);
      expect(dryRunBody.files).toEqual([]);
    });

    const modelFamilySource = readModelFamilySource();
    expect(modelFamilySource).toContain("const fromPi = process.env.PI_MODEL?.trim();");
    expect(modelFamilySource).toContain("if (fromPi) return fromPi;");
  });

  test("H-2: adapters README documents every Pi env marker used by detection", () => {
    const readme = readAdaptersReadme();
    expect(readme).toContain("`PI_MODEL`");
    expect(readme).toContain("`PI_CODING_AGENT=true`");
    expect(readme).toContain("`AI_AGENT=pi`");
    expect(readme).toContain("model_env");
    expect(readme).toContain("does not install hooks, files, or durable/board integrations");
  });
});
