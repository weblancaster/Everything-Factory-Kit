import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readEvents } from "../src/events";
import { cli, draft, errCode, mkCtx, writePlan } from "./helpers";

type UserEnvOpts = {
  xdgConfigHome?: string | null;
  userConfigPath?: string | null;
  efkModel?: string | null;
  piModel?: string | null;
};

async function withUserConfigEnv<T>(opts: UserEnvOpts, fn: (env: { home: string }) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "efk-user-home-"));
  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    EFK_USER_CONFIG: process.env.EFK_USER_CONFIG,
    EFK_MODEL: process.env.EFK_MODEL,
    PI_MODEL: process.env.PI_MODEL,
  };

  process.env.HOME = home;
  if (opts.xdgConfigHome === undefined || opts.xdgConfigHome === null) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = opts.xdgConfigHome;

  if (opts.userConfigPath === undefined || opts.userConfigPath === null) delete process.env.EFK_USER_CONFIG;
  else process.env.EFK_USER_CONFIG = opts.userConfigPath;

  if (opts.efkModel === undefined || opts.efkModel === null) delete process.env.EFK_MODEL;
  else process.env.EFK_MODEL = opts.efkModel;

  if (opts.piModel === undefined || opts.piModel === null) delete process.env.PI_MODEL;
  else process.env.PI_MODEL = opts.piModel;

  try {
    return await fn({ home });
  } finally {
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev.XDG_CONFIG_HOME;
    if (prev.EFK_USER_CONFIG === undefined) delete process.env.EFK_USER_CONFIG; else process.env.EFK_USER_CONFIG = prev.EFK_USER_CONFIG;
    if (prev.EFK_MODEL === undefined) delete process.env.EFK_MODEL; else process.env.EFK_MODEL = prev.EFK_MODEL;
    if (prev.PI_MODEL === undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL = prev.PI_MODEL;
  }
}

function writeUserConfig(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function initFactory(allowAutonomy: boolean): Promise<ReturnType<typeof mkCtx>> {
  const ctx = mkCtx();
  const draftPath = draft(ctx, (d) => {
    d.autonomy = { allow: allowAutonomy };
  });
  expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);
  return ctx;
}

describe("self-82 user config", () => {
  test("AC-1: efk config --json returns defaults when no user config file exists", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const res = await cli(mkCtx(), "config", "--json");
      expect(res.code).toBe(0);
      const body = JSON.parse(res.out) as {
        path: string;
        model: { value: string | null; source: string };
        autonomy: { default: { value: string; source: string } };
      };
      expect(body.path).toBe(resolve(join(home, ".config", "efk", "config.yaml")));
      expect(body.model.value).toBeNull();
      expect(body.model.source).toBe("default");
      expect(body.autonomy.default.value).toBe("off");
      expect(body.autonomy.default.source).toBe("default");
    });
  });

  test("AC-2: user config path order is EFK_USER_CONFIG, then XDG_CONFIG_HOME, then HOME", async () => {
    await withUserConfigEnv({ xdgConfigHome: mkdtempSync(join(tmpdir(), "efk-user-xdg-")), userConfigPath: resolve("/tmp/efk-user-override.yaml") }, async () => {
      const body = JSON.parse((await cli(mkCtx(), "config", "--json")).out) as { path: string };
      expect(body.path).toBe(resolve("/tmp/efk-user-override.yaml"));
    });

    await withUserConfigEnv({ xdgConfigHome: mkdtempSync(join(tmpdir(), "efk-user-xdg-")), userConfigPath: null }, async () => {
      const xdg = process.env.XDG_CONFIG_HOME!;
      const body = JSON.parse((await cli(mkCtx(), "config", "--json")).out) as { path: string };
      expect(body.path).toBe(resolve(join(xdg, "efk", "config.yaml")));
    });

    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const body = JSON.parse((await cli(mkCtx(), "config", "--json")).out) as { path: string };
      expect(body.path).toBe(resolve(join(home, ".config", "efk", "config.yaml")));
    });
  });

  test("AC-3: invalid user config (unknown key or autonomy.default value) fails CONFIG_INVALID naming the file", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));
      writeUserConfig(path, "unknown: true\n");
      const badUnknown = await cli(mkCtx(), "config", "--json");
      expect(badUnknown.code).toBe(1);
      expect(errCode(badUnknown)).toBe("CONFIG_INVALID");
      expect(badUnknown.err).toContain(path);

      writeUserConfig(path, "autonomy:\n  default: maybe\n");
      const badAutonomy = await cli(mkCtx(), "config", "--json");
      expect(badAutonomy.code).toBe(1);
      expect(errCode(badAutonomy)).toBe("CONFIG_INVALID");
      expect(badAutonomy.err).toContain(path);
    });
  });

  test("AC-4: plan add author_model uses user model when EFK_MODEL unset, and EFK_MODEL wins when set", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null, efkModel: null, piModel: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));
      writeUserConfig(path, "model: user-model-x\n");
      const ctx = await initFactory(false);
      expect((await cli(ctx, "plan", "add", writePlan(ctx, "p1.yaml"))).code).toBe(0);
      const added = readEvents(ctx).filter((e) => e.event === "plan_added").at(-1);
      expect(added?.author_model).toBe("user-model-x");
    });

    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null, efkModel: "env-model-y", piModel: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));
      writeUserConfig(path, "model: user-model-x\n");
      const ctx = await initFactory(false);
      expect((await cli(ctx, "plan", "add", writePlan(ctx, "p1.yaml"))).code).toBe(0);
      const added = readEvents(ctx).filter((e) => e.event === "plan_added").at(-1);
      expect(added?.author_model).toBe("env-model-y");
    });
  });

  test("AC-5: with factory autonomy.allow true and user autonomy.default on, approve defaults to autonomous and --no-autonomous forces false", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));
      writeUserConfig(path, "autonomy:\n  default: on\n");
      const ctx = await initFactory(true);

      expect((await cli(ctx, "plan", "add", writePlan(ctx, "p1.yaml"))).code).toBe(0);
      expect((await cli(ctx, "approve", "p1")).code).toBe(0);
      const first = readEvents(ctx).filter((e) => e.event === "plan_approved" && e.plan_id === "p1").at(-1);
      expect(first?.autonomous).toBe(true);

      const p2 = writePlan(ctx, "p2.yaml", (s) => s.replace("id: p1", "id: p2"));
      expect((await cli(ctx, "plan", "add", p2)).code).toBe(0);
      expect((await cli(ctx, "approve", "p2", "--no-autonomous")).code).toBe(0);
      const second = readEvents(ctx).filter((e) => e.event === "plan_approved" && e.plan_id === "p2").at(-1);
      expect(second?.autonomous).toBe(false);
    });
  });

  test("AC-6: with factory autonomy disallowed and user autonomy.default on, plain approve falls back with notice; explicit --autonomous fails", async () => {
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      const path = resolve(join(home, ".config", "efk", "config.yaml"));
      writeUserConfig(path, "autonomy:\n  default: on\n");
      const ctx = await initFactory(false);

      expect((await cli(ctx, "plan", "add", writePlan(ctx, "p1.yaml"))).code).toBe(0);
      const approved = await cli(ctx, "approve", "p1");
      expect(approved.code).toBe(0);
      expect(approved.out).toContain("notice: autonomy.default is on");
      const event = readEvents(ctx).filter((e) => e.event === "plan_approved" && e.plan_id === "p1").at(-1);
      expect(event?.autonomous).toBe(false);

      const blocked = await cli(ctx, "approve", "p1", "--autonomous");
      expect(blocked.code).toBe(1);
      expect(errCode(blocked)).toBe("AUTONOMY_NOT_ALLOWED");
    });
  });

  test("AC-7: shared env helper sets HOME to a temp dir and explicitly controls XDG_CONFIG_HOME and EFK_USER_CONFIG", async () => {
    const beforeHome = process.env.HOME;
    await withUserConfigEnv({ xdgConfigHome: null, userConfigPath: null }, async ({ home }) => {
      expect(process.env.HOME).toBe(home);
      expect(process.env.XDG_CONFIG_HOME).toBeUndefined();
      expect(process.env.EFK_USER_CONFIG).toBeUndefined();
      expect((await cli(mkCtx(), "config", "--json")).code).toBe(0);
    });
    expect(process.env.HOME).toBe(beforeHome);
  });
});
