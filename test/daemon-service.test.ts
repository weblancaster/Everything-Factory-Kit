import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkCtx, cli, draft } from "./helpers";
import {
  buildDaemonServiceInfo,
  getDaemonServiceName,
  installDaemonService,
  uninstallDaemonService,
  type DaemonServiceDryRun,
} from "../src/commands/daemon-service";
import { doctor } from "../src/commands/doctor";
import { daemonStatus, writeDaemonHeartbeat, type DaemonHeartbeat } from "../src/commands/daemon";

describe("daemon service (self-54)", () => {
  test("AC-1b: daemon install --efk-bin sets the service binary", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    await cli(ctx, "init", "--from", draftPath);

    const withOverride = await cli(ctx, "daemon", "install", "--dry-run", "--efk-bin", "/abs/efk");
    expect(withOverride.code).toBe(0);
    const parsedWith = JSON.parse(withOverride.out) as { content: string };
    expect(parsedWith.content).toContain("/abs/efk");
    expect(parsedWith.content).toContain("daemon");

    const withoutOverride = await cli(ctx, "daemon", "install", "--dry-run");
    expect(withoutOverride.code).toBe(0);
    const parsedWithout = JSON.parse(withoutOverride.out) as { content: string };
    expect(parsedWithout.content).not.toContain("/abs/efk");
  });

  test("AC-1: Dry run for install and for uninstall on each of darwin, linux and win32 (injectable platform value) prints the expected {path, content, commands} and writes no file and runs no command; shown by named tests (6 cases)", async () => {
    const ctx = mkCtx();
    const fakeHome = join(ctx.root, "home");
    mkdirSync(fakeHome, { recursive: true });

    let runCommandCalled = false;
    const runner = (_cmd: string[]) => {
      runCommandCalled = true;
      return { status: 0, stdout: "", stderr: "" };
    };

    const platforms: NodeJS.Platform[] = ["darwin", "linux", "win32"];
    const serviceName = getDaemonServiceName(realpathSync(ctx.root));

    for (const platform of platforms) {
      // 1. Dry run install
      runCommandCalled = false;
      const installRes = installDaemonService(ctx, {
        platform,
        homeDir: fakeHome,
        uid: 1000,
        runner,
        dryRun: true,
      }) as DaemonServiceDryRun;

      expect(installRes).toBeDefined();
      expect(typeof installRes.path).toBe("string");
      expect(typeof installRes.content).toBe("string");
      expect(Array.isArray(installRes.commands)).toBe(true);
      expect(installRes.commands.length).toBeGreaterThan(0);
      expect(runCommandCalled).toBe(false);

      if (platform === "darwin") {
        expect(installRes.path).toBe(join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${serviceName}.plist`));
        expect(installRes.content).toContain("<key>Label</key>");
        expect(installRes.content).toContain(`io.everythingfactory.${serviceName}`);
        expect(installRes.content).toContain("<key>RunAtLoad</key>");
        expect(installRes.content).toContain("<key>KeepAlive</key>");
        expect(installRes.commands.some((c) => c.includes("launchctl") && c.includes("bootstrap"))).toBe(true);
      } else if (platform === "linux") {
        expect(installRes.path).toBe(join(fakeHome, ".config", "systemd", "user", `${serviceName}.service`));
        expect(installRes.content).toContain("Restart=on-failure");
        expect(installRes.content).toContain(`ExecStart=`);
        expect(installRes.commands.some((c) => c.includes("systemctl") && c.includes("enable"))).toBe(true);
      } else if (platform === "win32") {
        expect(installRes.path).toBe(serviceName);
        expect(installRes.content).toContain("cmd.exe");
        expect(installRes.commands.some((c) => c.includes("schtasks") && c.includes("/Create"))).toBe(true);
      }

      // Check no file written
      if (platform !== "win32") {
        expect(existsSync(installRes.path)).toBe(false);
      }

      // 2. Dry run uninstall
      runCommandCalled = false;
      const uninstallRes = uninstallDaemonService(ctx, {
        platform,
        homeDir: fakeHome,
        uid: 1000,
        runner,
        dryRun: true,
      }) as DaemonServiceDryRun;

      expect(uninstallRes).toBeDefined();
      expect(typeof uninstallRes.path).toBe("string");
      expect(typeof uninstallRes.content).toBe("string");
      expect(Array.isArray(uninstallRes.commands)).toBe(true);
      expect(uninstallRes.commands.length).toBeGreaterThan(0);
      expect(runCommandCalled).toBe(false);

      if (platform === "darwin") {
        expect(uninstallRes.path).toBe(join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${serviceName}.plist`));
        expect(uninstallRes.commands.some((c) => c.includes("launchctl") && c.includes("bootout"))).toBe(true);
      } else if (platform === "linux") {
        expect(uninstallRes.path).toBe(join(fakeHome, ".config", "systemd", "user", `${serviceName}.service`));
        expect(uninstallRes.commands.some((c) => c.includes("systemctl") && c.includes("disable"))).toBe(true);
      } else if (platform === "win32") {
        expect(uninstallRes.path).toBe(serviceName);
        expect(uninstallRes.commands.some((c) => c.includes("schtasks") && c.includes("/Delete"))).toBe(true);
      }

      // Check no file written
      if (platform !== "win32") {
        expect(existsSync(uninstallRes.path)).toBe(false);
      }
    }
  });

  test("AC-2: Install then uninstall with fakes on PATH: launchctl (darwin), systemctl (linux) and schtasks (win32) each receive the expected arguments, and the unit file (darwin, linux) is written then removed; shown by named tests (3 platforms)", async () => {
    const platforms: NodeJS.Platform[] = ["darwin", "linux", "win32"];

    for (const platform of platforms) {
      const baseCtx = mkCtx();
      const ctx = { ...baseCtx, root: realpathSync(baseCtx.root) };
      const fakeHome = join(ctx.root, "home");
      const fakeBinDir = join(ctx.root, "bin");
      const callsLog = join(ctx.root, "calls.log");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(fakeBinDir, { recursive: true });

      // Create fake executable for the platform command
      const toolName = platform === "darwin" ? "launchctl" : platform === "linux" ? "systemctl" : "schtasks";
      const toolScript = join(fakeBinDir, toolName);
      writeFileSync(
        toolScript,
        `#!/bin/sh\necho "$@" >> "${callsLog}"\nexit 0\n`,
      );
      chmodSync(toolScript, 0o755);

      const serviceName = getDaemonServiceName(realpathSync(ctx.root));
      const testEnv = {
        ...process.env,
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
      };

      // 1. Install
      const installRes = installDaemonService(ctx, {
        platform,
        homeDir: fakeHome,
        uid: 501,
        env: testEnv,
      });
      expect(installRes).toEqual(expect.objectContaining({ ok: true }));

      // Check unit file written on darwin and linux
      const unitPath =
        platform === "darwin"
          ? join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${serviceName}.plist`)
          : platform === "linux"
          ? join(fakeHome, ".config", "systemd", "user", `${serviceName}.service`)
          : serviceName;

      if (platform !== "win32") {
        expect(existsSync(unitPath)).toBe(true);
      }

      // Check tool command called with expected arguments
      const callsAfterInstall = existsSync(callsLog) ? readFileSync(callsLog, "utf8") : "";
      if (platform === "darwin") {
        expect(callsAfterInstall).toContain(`bootstrap gui/501 ${unitPath}`);
      } else if (platform === "linux") {
        expect(callsAfterInstall).toContain("daemon-reload");
        expect(callsAfterInstall).toContain(`enable --now ${serviceName}.service`);
      } else if (platform === "win32") {
        expect(callsAfterInstall).toContain(`/Create /TN ${serviceName} /SC ONLOGON`);
      }

      // 2. Uninstall
      const uninstallRes = uninstallDaemonService(ctx, {
        platform,
        homeDir: fakeHome,
        uid: 501,
        env: testEnv,
      });
      expect(uninstallRes).toEqual(expect.objectContaining({ ok: true }));

      // Check unit file removed on darwin and linux
      if (platform !== "win32") {
        expect(existsSync(unitPath)).toBe(false);
      }

      // Check uninstall calls
      const callsAfterUninstall = readFileSync(callsLog, "utf8");
      if (platform === "darwin") {
        expect(callsAfterUninstall).toContain(`bootout gui/501 ${unitPath}`);
      } else if (platform === "linux") {
        expect(callsAfterUninstall).toContain(`disable --now ${serviceName}.service`);
      } else if (platform === "win32") {
        expect(callsAfterUninstall).toContain(`/Delete /TN ${serviceName} /F`);
      }
    }
  });

  test("AC-3: Env safety: the generated unit/command contains only EFK_ACTOR, PATH and HOME and never the value of another parent env var (a fake GH_TOKEN); shown by a named test", () => {
    const ctx = mkCtx();
    const fakeHome = join(ctx.root, "home");
    const fakeToken = "ghp_SECRET_TOKEN_VALUE_XYZ_123456789";
    const customEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: fakeHome,
      GH_TOKEN: fakeToken,
      SECRET_KEY: "secret_123",
      AWS_SECRET_ACCESS_KEY: "aws_secret_456",
    };

    const platforms: NodeJS.Platform[] = ["darwin", "linux", "win32"];
    for (const platform of platforms) {
      const info = buildDaemonServiceInfo(ctx.root, {
        platform,
        homeDir: fakeHome,
        env: customEnv,
      });

      // Unit content must contain EFK_ACTOR, PATH, HOME
      expect(info.unitContent).toContain("EFK_ACTOR");
      expect(info.unitContent).toContain("agent:daemon");
      expect(info.unitContent).toContain(fakeHome);
      expect(info.unitContent).toContain("/usr/local/bin:/usr/bin:/bin");

      // Unit content must NOT contain fake tokens or variables
      expect(info.unitContent).not.toContain(fakeToken);
      expect(info.unitContent).not.toContain("GH_TOKEN");
      expect(info.unitContent).not.toContain("secret_123");
      expect(info.unitContent).not.toContain("aws_secret_456");

      // Also verify commands generated do not contain fakeToken
      for (const cmd of [...info.installCommands, ...info.uninstallCommands]) {
        for (const arg of cmd) {
          expect(arg).not.toContain(fakeToken);
          expect(arg).not.toContain("secret_123");
          expect(arg).not.toContain("aws_secret_456");
        }
      }
    }
  });

  test("AC-4: efk daemon status reports service {installed: true, path: <unit path>} after install and installed false after uninstall; shown by a named test", async () => {
    const ctx = mkCtx();
    const fakeHome = join(ctx.root, "home");
    mkdirSync(fakeHome, { recursive: true });

    const runner = () => ({ status: 0, stdout: "", stderr: "" });
    const opts = {
      platform: "darwin" as NodeJS.Platform,
      homeDir: fakeHome,
      uid: 501,
      runner,
    };

    // Before install
    const st0 = daemonStatus(ctx, opts);
    expect(st0.service).toEqual({
      installed: false,
      path: join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${getDaemonServiceName(realpathSync(ctx.root))}.plist`),
    });

    // After install
    installDaemonService(ctx, opts);
    const st1 = daemonStatus(ctx, opts);
    expect(st1.service).toEqual({
      installed: true,
      path: join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${getDaemonServiceName(realpathSync(ctx.root))}.plist`),
    });

    // After uninstall
    uninstallDaemonService(ctx, opts);
    const st2 = daemonStatus(ctx, opts);
    expect(st2.service).toEqual({
      installed: false,
      path: join(fakeHome, "Library", "LaunchAgents", `io.everythingfactory.${getDaemonServiceName(realpathSync(ctx.root))}.plist`),
    });
  });

  test("AC-5: Doctor: with the service installed and interval 30, a heartbeat 91 s old is reported as stale and one 89 s old is not; with no service installed no stale finding appears; shown by a named test", async () => {
    const ctx = mkCtx();
    const draftPath = draft(ctx);
    expect((await cli(ctx, "init", "--from", draftPath)).code).toBe(0);

    const fakeHome = join(ctx.root, "home");
    mkdirSync(fakeHome, { recursive: true });

    const runner = () => ({ status: 0, stdout: "", stderr: "" });
    const serviceOpts = {
      platform: "darwin" as NodeJS.Platform,
      homeDir: fakeHome,
      uid: 501,
      runner,
    };

    // 1. No service installed: no DAEMON_SERVICE_STALE finding regardless of heartbeat
    const nowMs = 1700000000000;
    ctx.now = () => new Date(nowMs);

    const findingsNoService = doctor(ctx, serviceOpts);
    expect(findingsNoService.some((f) => f.code === "DAEMON_SERVICE_STALE")).toBe(false);

    // Write a very old heartbeat with no service installed
    const oldHb: DaemonHeartbeat = {
      pid: 1234,
      started_at: new Date(nowMs - 200_000).toISOString(),
      last_tick_at: new Date(nowMs - 200_000).toISOString(),
      ticks: 1,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    };
    writeDaemonHeartbeat(ctx, oldHb);
    const findingsStillNoService = doctor(ctx, serviceOpts);
    expect(findingsStillNoService.some((f) => f.code === "DAEMON_SERVICE_STALE")).toBe(false);

    // 2. Install service
    installDaemonService(ctx, serviceOpts);

    // 3. Heartbeat 91s old (3 * interval = 90s, so 91s is > 90s -> stale)
    const staleHb: DaemonHeartbeat = {
      pid: 1234,
      started_at: new Date(nowMs - 91_000).toISOString(),
      last_tick_at: new Date(nowMs - 91_000).toISOString(),
      ticks: 2,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    };
    writeDaemonHeartbeat(ctx, staleHb);

    const findingsStale = doctor(ctx, serviceOpts);
    const staleFinding = findingsStale.find((f) => f.code === "DAEMON_SERVICE_STALE");
    expect(staleFinding).toBeDefined();
    expect(staleFinding!.level).toBe("WARN");
    expect(staleFinding!.message).toContain("stale");

    // 4. Heartbeat 89s old (89s < 90s -> not stale)
    const freshHb: DaemonHeartbeat = {
      pid: 1234,
      started_at: new Date(nowMs - 89_000).toISOString(),
      last_tick_at: new Date(nowMs - 89_000).toISOString(),
      ticks: 3,
      last_tick: { plan_reviews: 0, runs: 0, releases: 0, errors: [] },
    };
    writeDaemonHeartbeat(ctx, freshHb);

    const findingsFresh = doctor(ctx, serviceOpts);
    expect(findingsFresh.some((f) => f.code === "DAEMON_SERVICE_STALE")).toBe(false);

    // 5. Service installed but no heartbeat at all
    rmSync(join(ctx.root, ".factory", "daemon.json"), { force: true });
    const findingsNoHb = doctor(ctx, serviceOpts);
    expect(findingsNoHb.some((f) => f.code === "DAEMON_SERVICE_STALE")).toBe(true);
  });

  test("AC-6: docs/reference.md and START-HERE.md describe install with explicit user consent, and site/start.md is identical; shown by file:line", () => {
    const root = join(import.meta.dir, "..");
    const startHere = readFileSync(join(root, "START-HERE.md"), "utf8");
    const siteStart = readFileSync(join(root, "site", "start.md"), "utf8");
    const ref = readFileSync(join(root, "docs", "reference.md"), "utf8");

    // Both START-HERE.md and site/start.md describe install with explicit consent
    expect(startHere).toContain("Ask the user if the factory should keep running in the background; only on a clear yes run `efk daemon install`.");
    expect(siteStart).toContain("Ask the user if the factory should keep running in the background; only on a clear yes run `efk daemon install`.");
    expect(ref).toContain("Ask the user if the factory should keep running in the background; only on a clear yes run `efk daemon install`.");

    // site/start.md is byte-identical to START-HERE.md
    expect(Buffer.from(siteStart)).toEqual(Buffer.from(startHere));
  });
});
