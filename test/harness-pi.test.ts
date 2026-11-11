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
  test("H-1 detects pi from fixture env via efk harness --json", async () => {
    await withEnv({
      EFK_HARNESS_ADAPTER: undefined,
      PI_MODEL: readFixture("env.json").PI_MODEL,
      PI_CODING_AGENT: undefined,
      AI_AGENT: undefined,
    }, async () => {
      const r = await cli(mkCtx(), "harness", "--json");
      expect(r.code).toBe(0);
      const out = JSON.parse(r.out) as { id: string; source: string };
      expect(out.id).toBe("pi");
      expect(out.source).toBe("env");
    });
  });

  test("H-1 empty env fixture does not detect pi via efk harness --json", async () => {
    const fixture = readFixture("empty.json");
    expect(Object.keys(fixture)).toHaveLength(0);
    await withEnv({
      EFK_HARNESS_ADAPTER: undefined,
      PI_MODEL: undefined,
      PI_CODING_AGENT: undefined,
      AI_AGENT: undefined,
    }, async () => {
      const r = await cli(mkCtx(), "harness", "--json");
      expect(r.code).toBe(0);
      const out = JSON.parse(r.out) as { id: string };
      expect(out.id).not.toBe("pi");
    });
  });

  test("H-3 EFK_HARNESS_ADAPTER=pi reports only model_env and dry-run install has zero files", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "pi", PI_MODEL: undefined, PI_CODING_AGENT: undefined, AI_AGENT: undefined }, async () => {
      const status = await cli(mkCtx(), "harness", "--json");
      expect(status.code).toBe(0);
      const json = JSON.parse(status.out) as { id: string; source: string; capabilities: string[] };
      expect(json.id).toBe("pi");
      expect(json.source).toBe("override");
      expect(json.capabilities).toEqual(["model_env"]);

      const install = await cli(mkCtx(), "harness", "install", "--dry-run", "--harness", "pi");
      expect(install.code).toBe(0);
      const installJson = JSON.parse(install.out) as { files: string[] };
      expect(installJson.files).toEqual([]);
    });
  });

  test("H-2 adapters README documents every Pi env marker used by detection", () => {
    const readme = readAdaptersReadme();
    expect(readme).toContain("`PI_MODEL`");
    expect(readme).toContain("`PI_CODING_AGENT=true`");
    expect(readme).toContain("`AI_AGENT=pi`");
    expect(readme).toContain("model_env");
    expect(readme).toContain("does not install hooks, files, or durable/board integrations");
  });
});
