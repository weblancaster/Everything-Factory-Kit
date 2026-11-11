import { createHash } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { type Ctx, fpath } from "../ctx";

export type DaemonServiceInfo = {
  name: string;
  platform: NodeJS.Platform;
  unitPath: string;
  unitContent: string;
  installCommands: string[][];
  uninstallCommands: string[][];
};

export type DaemonServiceDryRun = {
  path: string;
  content: string;
  commands: string[];
};

export type DaemonServiceStatus = {
  installed: boolean;
  path: string;
};

export type DaemonServiceOptions = {
  platform?: NodeJS.Platform;
  homeDir?: string;
  uid?: number;
  efkBin?: string;
  env?: NodeJS.ProcessEnv;
  runner?: (command: string[]) => { status: number; stdout: string; stderr: string };
};

export function getDaemonServiceName(absRoot: string): string {
  const hash = createHash("sha256").update(absRoot).digest("hex").slice(0, 8);
  return `efk-${hash}`;
}

function resolveCommandTokens(
  absRoot: string,
  efkBinOverride?: string,
): string[] {
  if (efkBinOverride) {
    return [resolve(efkBinOverride), "daemon"];
  }
  const self = process.env.EFK_CLI_PATH;
  if (self && existsSync(self)) {
    return [process.execPath, resolve(self), "daemon"];
  }
  // Fallback to bun + src/cli.ts or efk
  const cliPath = join(absRoot, "src", "cli.ts");
  if (existsSync(cliPath)) {
    return [process.execPath, resolve(cliPath), "daemon"];
  }
  return ["efk", "daemon"];
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildDaemonServiceInfo(
  absRoot: string,
  opts: DaemonServiceOptions = {},
): DaemonServiceInfo {
  const platform = opts.platform ?? process.platform;
  const name = getDaemonServiceName(absRoot);
  const home = opts.homeDir ?? homedir();
  const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  const curEnv = opts.env ?? process.env;
  const pathVal = curEnv.PATH ?? "";
  const homeVal = home;

  const cmdTokens = resolveCommandTokens(absRoot, opts.efkBin);
  const logPath = join(absRoot, ".factory", "daemon.log");

  if (platform === "darwin") {
    const unitPath = join(home, "Library", "LaunchAgents", `io.everythingfactory.${name}.plist`);
    const programArgsXml = cmdTokens.map((t) => `    <string>${escapeXml(t)}</string>`).join("\n");
    const unitContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.everythingfactory.${name}</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(absRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>EFK_ACTOR</key>
    <string>agent:daemon</string>
    <key>PATH</key>
    <string>${escapeXml(pathVal)}</string>
    <key>HOME</key>
    <string>${escapeXml(homeVal)}</string>
  </dict>
</dict>
</plist>
`;
    const installCommands = [
      ["launchctl", "bootstrap", `gui/${uid}`, unitPath],
    ];
    const uninstallCommands = [
      ["launchctl", "bootout", `gui/${uid}`, unitPath],
    ];
    return {
      name,
      platform,
      unitPath,
      unitContent,
      installCommands,
      uninstallCommands,
    };
  }

  if (platform === "linux") {
    const unitPath = join(home, ".config", "systemd", "user", `${name}.service`);
    const execStartStr = cmdTokens.map((t) => (t.includes(" ") ? `"${t}"` : t)).join(" ");
    const unitContent = `[Unit]
Description=EFK daemon for ${absRoot}

[Service]
Type=simple
WorkingDirectory=${absRoot}
ExecStart=${execStartStr}
Restart=on-failure
StandardOutput=append:${logPath}
StandardError=append:${logPath}
Environment="EFK_ACTOR=agent:daemon"
Environment="PATH=${pathVal}"
Environment="HOME=${homeVal}"

[Install]
WantedBy=default.target
`;
    const installCommands = [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", `${name}.service`],
    ];
    const uninstallCommands = [
      ["systemctl", "--user", "disable", "--now", `${name}.service`],
      ["systemctl", "--user", "daemon-reload"],
    ];
    return {
      name,
      platform,
      unitPath,
      unitContent,
      installCommands,
      uninstallCommands,
    };
  }

  if (platform === "win32") {
    const unitPath = name;
    const escapedTokens = cmdTokens.map((t) => (t.includes(" ") ? `\\"${t}\\"` : t)).join(" ");
    const fullCmd = `cmd.exe /c "set EFK_ACTOR=agent:daemon&& set PATH=${pathVal}&& set HOME=${homeVal}&& cd /d "${absRoot}" && ${escapedTokens} >> "${logPath}" 2>&1"`;
    const unitContent = fullCmd;
    const installCommands = [
      ["schtasks", "/Create", "/TN", name, "/SC", "ONLOGON", "/TR", fullCmd, "/F"],
    ];
    const uninstallCommands = [
      ["schtasks", "/Delete", "/TN", name, "/F"],
    ];
    return {
      name,
      platform,
      unitPath,
      unitContent,
      installCommands,
      uninstallCommands,
    };
  }

  throw new Error(`Unsupported platform for daemon service: ${platform}`);
}

function createDefaultRunner(customEnv?: NodeJS.ProcessEnv): (command: string[]) => { status: number; stdout: string; stderr: string } {
  return (command: string[]) => {
    const [bin, ...args] = command;
    const res = spawnSync(bin!, args, {
      encoding: "utf8",
      env: customEnv ?? process.env,
    });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  };
}

export function formatCommand(cmd: string[]): string {
  return cmd.map((c) => (c.includes(" ") ? `"${c}"` : c)).join(" ");
}

export function installDaemonService(
  ctx: Ctx,
  opts: DaemonServiceOptions & { dryRun?: boolean } = {},
): DaemonServiceDryRun | { ok: true; path: string; name: string } {
  const absRoot = resolve(ctx.root);
  const info = buildDaemonServiceInfo(absRoot, opts);

  if (opts.dryRun) {
    return {
      path: info.unitPath,
      content: info.unitContent,
      commands: info.installCommands.map(formatCommand),
    };
  }

  // Create directory for unit file if applicable
  if (info.platform === "darwin" || info.platform === "linux") {
    mkdirSync(dirname(info.unitPath), { recursive: true });
    writeFileSync(info.unitPath, info.unitContent, "utf8");
  }

  // Ensure log directory exists
  mkdirSync(fpath(ctx), { recursive: true });

  const runner = opts.runner ?? createDefaultRunner(opts.env);
  for (const cmd of info.installCommands) {
    runner(cmd);
  }

  // Notice about credentials
  process.stdout.write(
    "Note: Service units only inherit EFK_ACTOR, PATH, and HOME. Tool tokens (e.g. GH_TOKEN) must come from the tool's own credential store (e.g. `gh auth login`).\n",
  );

  return { ok: true, path: info.unitPath, name: info.name };
}

export function uninstallDaemonService(
  ctx: Ctx,
  opts: DaemonServiceOptions & { dryRun?: boolean } = {},
): DaemonServiceDryRun | { ok: true; path: string; name: string } {
  const absRoot = resolve(ctx.root);
  const info = buildDaemonServiceInfo(absRoot, opts);

  if (opts.dryRun) {
    return {
      path: info.unitPath,
      content: info.unitContent,
      commands: info.uninstallCommands.map(formatCommand),
    };
  }

  const runner = opts.runner ?? createDefaultRunner(opts.env);
  for (const cmd of info.uninstallCommands) {
    runner(cmd);
  }

  if (info.platform === "darwin" || info.platform === "linux") {
    if (existsSync(info.unitPath)) {
      unlinkSync(info.unitPath);
    }
  }

  return { ok: true, path: info.unitPath, name: info.name };
}

export function getDaemonServiceStatus(
  ctx: Ctx,
  opts: DaemonServiceOptions = {},
): DaemonServiceStatus {
  const absRoot = resolve(ctx.root);
  const info = buildDaemonServiceInfo(absRoot, opts);

  if (info.platform === "darwin" || info.platform === "linux") {
    const installed = existsSync(info.unitPath);
    return { installed, path: info.unitPath };
  }

  if (info.platform === "win32") {
    const runner = opts.runner ?? createDefaultRunner(opts.env);
    const res = runner(["schtasks", "/Query", "/TN", info.name]);
    const installed = res.status === 0;
    return { installed, path: info.unitPath };
  }

  return { installed: false, path: "" };
}
