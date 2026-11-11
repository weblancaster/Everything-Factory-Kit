import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCurrentModel } from "../src/model-family";
import { harnessAdapters } from "../src/harness/registry";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";

async function setupQueuedTask(ctx: ReturnType<typeof mkCtx>): Promise<void> {
  expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);
  const add = await cli(ctx, "plan", "add", writePlan(ctx));
  expect(add.code).toBe(0);
  const planId = (JSON.parse(add.out) as { plan_id: string }).plan_id;
  expect((await cli(ctx, "approve", planId)).code).toBe(0);
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("harness command", () => {
  test("AC-1: Override wins: EFK_HARNESS_ADAPTER=fake -> efk harness --json returns id fake and source override", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "fake" }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string; source: string };
      expect(body.id).toBe("fake");
      expect(body.source).toBe("override");
    });
  });

  test("AC-2: Unknown override fails HARNESS_UNKNOWN; attribution label EFK_HARNESS stays free-form and does not change command behaviour", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "bogus" }, async () => {
      const bad = await cli(mkCtx(), "harness", "--json");
      expect(bad.code).toBe(1);
      expect(errCode(bad)).toBe("HARNESS_UNKNOWN");
    });

    const ctxA = mkCtx();
    const ctxB = mkCtx();
    const base = await cli(ctxA, "board");
    await withEnv({ EFK_HARNESS: "pi-build", EFK_HARNESS_ADAPTER: undefined }, async () => {
      const labeled = await cli(ctxB, "board");
      expect(labeled.code).toBe(base.code);
      expect(labeled.out).toBe(base.out);
    });
  });

  test("AC-3: none is inert: EFK_HARNESS_ADAPTER=none returns id none with empty capabilities", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "none" }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      const body = JSON.parse(res.out) as { id: string; capabilities: unknown[] };
      expect(body.id).toBe("none");
      expect(body.capabilities).toEqual([]);
    });
  });

  test("AC-3b: Events unchanged when fake is detected vs override none (same harness/actor fields)", async () => {
    const fixedNow = new Date("2026-01-01T00:00:00.000Z");
    const a = mkCtx({ now: () => fixedNow, opId: "op-harness" });
    const b = mkCtx({ now: () => fixedNow, opId: "op-harness" });
    await setupQueuedTask(a);
    await setupQueuedTask(b);

    await withEnv({ EFK_HARNESS_ADAPTER: "", EFK_TEST_FAKE_HARNESS: "1" }, async () => {
      expect((await cli(a, "next", "--role", "engineer", "--json", "--op-id", "same-op")).code).toBe(0);
    });
    await withEnv({ EFK_HARNESS_ADAPTER: "none", EFK_TEST_FAKE_HARNESS: "1" }, async () => {
      expect((await cli(b, "next", "--role", "engineer", "--json", "--op-id", "same-op")).code).toBe(0);
    });

    const lastA = JSON.parse(readFileSync(join(a.root, ".factory", "events.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}") as { harness?: string | null; actor?: unknown; model?: string | null };
    const lastB = JSON.parse(readFileSync(join(b.root, ".factory", "events.jsonl"), "utf8").trim().split("\n").at(-1) ?? "{}") as { harness?: string | null; actor?: unknown; model?: string | null };
    expect(lastA.harness).toBe(lastB.harness);
    expect(lastA.actor).toEqual(lastB.actor);
    expect(lastA.model).toBe(lastB.model);
  });

  test("AC-9: model resolution unchanged with fake detected: PI_MODEL still wins", async () => {
    await withEnv({ EFK_HARNESS_ADAPTER: "", EFK_TEST_FAKE_HARNESS: "1", PI_MODEL: "pi-model-123" }, async () => {
      const res = await cli(mkCtx(), "harness", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as { id: string; source: string };
      expect(body.id).toBe("fake");
      expect(body.source).toBe("env");
      expect(resolveCurrentModel("ctx-model")).toBe("pi-model-123");
    });
  });

  test("AC-11 no approval path in harness sources or generated files", () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) out.push(...walk(full));
        else out.push(full);
      }
      return out;
    };

    const harnessSources = walk(join(import.meta.dir, "..", "src", "harness"));
    const forbiddenImport = /from\s+["'][^"']*(approve|release|unblock|reject)[^"']*["']/;
    for (const source of harnessSources) {
      const text = readFileSync(source, "utf8");
      expect(forbiddenImport.test(text)).toBe(false);
    }

    const root = mkdtempSync(join(tmpdir(), "efk-harness-ac11-"));
    const forbiddenLine = /\b(approve|release|unblock|reject|apply)\b.*--confirm\s+[0-9a-f]+/i;
    for (const adapter of harnessAdapters({ BUN_TEST: "1" } as NodeJS.ProcessEnv)) {
      for (const integration of adapter.integrations) {
        for (const file of integration.files(root)) {
          for (const line of file.content.split("\n")) expect(forbiddenLine.test(line)).toBe(false);
        }
      }
    }
  });
});
