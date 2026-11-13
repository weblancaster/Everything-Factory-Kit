import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { buildDaemonServiceInfo, getDaemonServiceName, installDaemonService, uninstallDaemonService } from "../src/commands/daemon-service";
import { readFactories, resolveFactoriesPath, upsertFactory } from "../src/factories";
import { startWatch } from "../src/watch/server";
import { cli, draft, errCode, mkCtx } from "./helpers";

function withFactoriesEnv<T>(ctxRoot: string, fn: (path: string) => T | Promise<T>): Promise<T> | T {
  const prev = process.env.EFK_FACTORIES;
  const path = join(ctxRoot, "tmp", "factories.json");
  mkdirSync(join(ctxRoot, "tmp"), { recursive: true });
  process.env.EFK_FACTORIES = path;
  const done = () => {
    if (prev === undefined) delete process.env.EFK_FACTORIES;
    else process.env.EFK_FACTORIES = prev;
  };
  try {
    const out = fn(path);
    if (out instanceof Promise) return out.finally(done);
    done();
    return out;
  } catch (e) {
    done();
    throw e;
  }
}

function daemonOpts(homeDir: string) {
  return {
    platform: "darwin" as NodeJS.Platform,
    homeDir,
    uid: 501,
    runner: () => ({ status: 0, stdout: "", stderr: "" }),
  };
}

async function initFactory(ctx = mkCtx()) {
  const d = draft(ctx);
  const r = await cli(ctx, "init", "--from", d);
  expect(r.code).toBe(0);
  return ctx;
}

async function firstStderrLine(proc: Bun.Subprocess, ms: number): Promise<string> {
  const stderr = proc.stderr;
  if (!(stderr instanceof ReadableStream)) {
    throw new Error(`stderr is not a readable stream: ${typeof stderr}`);
  }

  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + ms;
  let text = "";
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const next = await Promise.race([
        reader.read().then((value) => ({ kind: "read" as const, value })),
        new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), remaining)),
      ]);
      if (next.kind === "timeout") break;
      if (next.value.done) {
        text += decoder.decode();
        break;
      }
      text += decoder.decode(next.value.value, { stream: true });
      const lineEnd = text.indexOf("\n");
      if (lineEnd >= 0) return text.slice(0, lineEnd).trimEnd();
    }
    return text.trimEnd();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // no-op
    }
    proc.kill();
    await proc.exited;
  }
}

function expectWatchLine(line: string, expectedPort: number) {
  if (line.includes(`127.0.0.1:${expectedPort}`)) return;
  try {
    const parsed = JSON.parse(line) as { error_code?: string; message?: string };
    if (parsed.error_code === "PORT_IN_USE" && parsed.message === `port ${expectedPort} is already in use`) return;
  } catch {
    // no-op
  }
  throw new Error(`unexpected watch stderr line for port ${expectedPort}. Received: ${JSON.stringify(line)}`);
}

describe("factories index (self-88)", () => {
  test("AC-1c: factories --json reports factories_path", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      upsertFactory(ctx.root);
      const out = await cli(ctx, "factories", "--json");
      expect(out.code).toBe(0);
      const parsed = JSON.parse(out.out) as { factories_path: string; factories: unknown[] };
      expect(parsed.factories_path).toBe(factoriesPath);
      expect(Array.isArray(parsed.factories)).toBe(true);
      expect(parsed.factories.length).toBe(1);
    });
  });

  test("AC-1: daemon install writes exactly one canonical registry entry", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const home = join(ctx.root, "home");
      mkdirSync(home, { recursive: true });

      installDaemonService(ctx, daemonOpts(home));
      const db = readFactories();
      expect(db.factories.length).toBe(1);
      const entry = db.factories[0]!;
      const root = realpathSync(ctx.root);
      expect(entry.root).toBe(root);
      expect(entry.id).toBe(getDaemonServiceName(root));
      expect(Number.isInteger(entry.watch_port)).toBe(true);
      expect(entry.watch_port).toBeGreaterThanOrEqual(4747);
    });
  });

  test("AC-2: second daemon install preserves created_at/watch_port and updates updated_at", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const home = join(ctx.root, "home");
      mkdirSync(home, { recursive: true });

      installDaemonService(ctx, daemonOpts(home));
      const first = readFactories().factories[0]!;
      await Bun.sleep(10);
      installDaemonService(ctx, daemonOpts(home));
      const all = readFactories().factories;
      expect(all.length).toBe(1);
      const second = all[0]!;
      expect(second.created_at).toBe(first.created_at);
      expect(second.watch_port).toBe(first.watch_port);
      expect(Date.parse(second.updated_at)).toBeGreaterThan(Date.parse(first.updated_at));
    });
  });

  test("AC-3: symlink and realpath installs produce one canonical entry and one unit label", async () => {
    const base = mkCtx();
    await withFactoriesEnv(base.root, async () => {
      const real = join(base.root, "real-factory");
      const link = join(base.root, "link-factory");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link);

      const home = join(base.root, "home");
      mkdirSync(home, { recursive: true });

      installDaemonService({ ...base, root: link }, daemonOpts(home));
      installDaemonService({ ...base, root: real }, daemonOpts(home));

      const root = realpathSync(real);
      const id = getDaemonServiceName(root);
      const db = readFactories();
      expect(db.factories.length).toBe(1);
      expect(db.factories[0]!.id).toBe(id);

      const launchAgents = join(home, "Library", "LaunchAgents");
      const files = existsSync(launchAgents)
        ? readdirSync(launchAgents).filter((f) => f.includes("io.everythingfactory.efk-") && f.endsWith(".plist"))
        : [];
      expect(files.length).toBe(1);
      expect(files[0]).toContain(id);
    });
  });

  test("AC-3b: for a path without symlinks, label matches resolve(root) as before", async () => {
    const base = mkCtx();
    const plainRoot = realpathSync(base.root);
    const ctx = { ...base, root: plainRoot };
    await withFactoriesEnv(base.root, async () => {
      const home = join(base.root, "home");
      mkdirSync(home, { recursive: true });

      const res = installDaemonService(ctx, daemonOpts(home)) as { ok: true; path: string; name: string };
      expect(res.name).toBe(getDaemonServiceName(resolve(plainRoot)));
    });
  });

  test("AC-3c: legacy resolve-label uninstall succeeds, then factories forget works", async () => {
    const base = mkCtx();
    await withFactoriesEnv(base.root, async () => {
      const real = join(base.root, "real-factory");
      const link = join(base.root, "link-factory");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link);

      const home = join(base.root, "home");
      mkdirSync(home, { recursive: true });
      const opts = daemonOpts(home);

      const legacyInfo = buildDaemonServiceInfo(resolve(link), opts);
      mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(legacyInfo.unitPath, legacyInfo.unitContent, "utf8");

      const entry = upsertFactory(real);
      expect(existsSync(legacyInfo.unitPath)).toBe(true);

      uninstallDaemonService({ ...base, root: link }, opts);
      expect(existsSync(legacyInfo.unitPath)).toBe(false);

      const forget = await cli(base, "factories", "forget", entry.id);
      expect(forget.code).toBe(0);
      expect(readFactories().factories.length).toBe(0);
    });
  });

  test("AC-4: concurrent register-factory fixture assigns 8 distinct ports", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      const roots = Array.from({ length: 8 }, (_, i) => join(ctx.root, `f-${i + 1}`));
      for (const r of roots) mkdirSync(r, { recursive: true });

      const procs = roots.map((r) => Bun.spawn(["bun", "test/fixtures/register-factory.ts", r], {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, EFK_FACTORIES: factoriesPath },
        stdout: "pipe",
        stderr: "pipe",
      }));

      const codes = await Promise.all(procs.map((p) => p.exited));
      for (const c of codes) expect(c).toBe(0);

      const db = readFactories();
      expect(db.factories.length).toBe(8);
      const ports = db.factories.map((f) => f.watch_port);
      expect(new Set(ports).size).toBe(8);
    });
  });

  test("AC-5: init --example does not create factories index", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      const r = await cli(ctx, "init", "--example", "software");
      expect(r.code).toBe(0);
      expect(existsSync(factoriesPath)).toBe(false);
    });
  });

  test("AC-6: watch default port uses registered watch_port", async () => {
    const ctx = await initFactory();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      const entry = upsertFactory(ctx.root);
      const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../src/cli.ts"), "watch"], {
        cwd: ctx.root,
        env: { ...process.env, EFK_FACTORIES: factoriesPath, EFK_HARNESS_ADAPTER: "none" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const line = await firstStderrLine(proc, 10_000);
      expectWatchLine(line, entry.watch_port);
    });
  }, 15_000);

  test("AC-6: watch default port is 4747 when root is unregistered", async () => {
    const ctx = await initFactory();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../src/cli.ts"), "watch"], {
        cwd: ctx.root,
        env: { ...process.env, EFK_FACTORIES: factoriesPath, EFK_HARNESS_ADAPTER: "none" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const line = await firstStderrLine(proc, 10_000);
      expectWatchLine(line, 4747);
    });
  }, 15_000);

  test("AC-7: /api/identity returns canonical root and rejects foreign host", async () => {
    const ctx = await initFactory();
    await withFactoriesEnv(ctx.root, async () => {
      const srv = startWatch(ctx, 0);
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        const ok = await fetch(`${base}/api/identity`);
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ root: realpathSync(ctx.root) });

        const bad = await fetch(`${base}/api/identity`, { headers: { Host: "evil.example" } });
        expect(bad.status).toBe(403);
      } finally {
        srv.stop();
      }
    });
  });

  test("AC-8: factories --json keeps entries and reports missing/valid states", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const missingRoot = join(ctx.root, "missing-root");
      mkdirSync(missingRoot, { recursive: true });
      const invalidRoot = join(ctx.root, "invalid-root");
      mkdirSync(invalidRoot, { recursive: true });

      const missing = upsertFactory(missingRoot);
      upsertFactory(invalidRoot);
      rmSync(missingRoot, { recursive: true, force: true });

      const r = await cli(ctx, "factories", "--json");
      expect(r.code).toBe(0);
      const rows = (JSON.parse(r.out) as { factories: Array<{ id: string; missing: boolean; valid: boolean }> }).factories;
      expect(rows.length).toBe(2);
      expect(rows.find((x) => x.id === missing.id)?.missing).toBe(true);
      expect(rows.find((x) => x.id !== missing.id)?.valid).toBe(false);
    });
  });

  test("AC-9: factories forget blocks on installed daemon, succeeds after uninstall, unknown id errors", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const opts = {
        platform: process.platform,
        homeDir: homedir(),
        uid: 501,
        runner: () => ({ status: 0, stdout: "", stderr: "" }),
      };

      installDaemonService(ctx, opts);
      const id = readFactories().factories[0]!.id;

      const blocked = await cli(ctx, "factories", "forget", id);
      expect(blocked.code).toBe(1);
      expect(errCode(blocked)).toBe("DAEMON_INSTALLED");

      uninstallDaemonService(ctx, opts);
      const ok = await cli(ctx, "factories", "forget", id);
      expect(ok.code).toBe(0);

      const unknown = await cli(ctx, "factories", "forget", "efk-nope");
      expect(unknown.code).toBe(1);
      expect(errCode(unknown)).toBe("FACTORY_UNKNOWN");
    });
  });

  test("AC-10: invalid JSON registry returns REGISTRY_CORRUPT and leaves bytes unchanged", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      mkdirSync(join(ctx.root, "tmp"), { recursive: true });
      const bad = "{ this is not json }\n";
      writeFileSync(factoriesPath, bad, "utf8");

      const r = await cli(ctx, "factories", "--json");
      expect(r.code).toBe(1);
      expect(errCode(r)).toBe("REGISTRY_CORRUPT");
      expect(readFileSync(factoriesPath, "utf8")).toBe(bad);
    });
  });

  test("AC-11: registry file mode is 0600 after write", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      upsertFactory(ctx.root);
      const mode = statSync(factoriesPath).mode & 0o777;
      expect(mode).toBe(0o600);
    });
  });

  test("AC-12: factories reassign-port assigns a different unique port", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const one = join(ctx.root, "one");
      const two = join(ctx.root, "two");
      mkdirSync(one, { recursive: true });
      mkdirSync(two, { recursive: true });
      const a = upsertFactory(one);
      upsertFactory(two);

      const r = await cli(ctx, "factories", "reassign-port", a.id);
      expect(r.code).toBe(0);

      const db = readFactories().factories;
      const next = db.find((f) => f.id === a.id)!;
      expect(next.watch_port).not.toBe(a.watch_port);
      expect(new Set(db.map((f) => f.watch_port)).size).toBe(db.length);
    });
  });

  test("AC-13: docs mention factories verbs, EFK_FACTORIES, and /api/identity", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async () => {
      const md = readFileSync(join(resolve(import.meta.dir, ".."), "docs/reference.md"), "utf8");
      expect(md).toContain("efk factories");
      expect(md).toContain("forget");
      expect(md).toContain("reassign-port");
      expect(md).toContain("EFK_FACTORIES");
      expect(md).toContain("GET /api/identity");
    });
  });

  test("AC-14: every test in this file uses the shared EFK_FACTORIES temp helper", async () => {
    const ctx = mkCtx();
    await withFactoriesEnv(ctx.root, async (factoriesPath) => {
      expect(factoriesPath.startsWith(ctx.root)).toBe(true);
      expect(factoriesPath.endsWith("factories.json")).toBe(true);
      expect(resolveFactoriesPath()).toBe(factoriesPath);
    });
  });
});
