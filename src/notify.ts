import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { scrubString } from "./scrub";
import { fpath, type Ctx } from "./ctx";

export type NotifyPlatform = "darwin" | "linux" | "win32" | string;

export type NotifyOptions = {
  platform?: NotifyPlatform;
  env?: Record<string, string | undefined>;
};

export const MAX_NOTIFY_TITLE_LEN = 60;
export const MAX_NOTIFY_BODY_LEN = 200;

export function scrubAndCap(text: string, maxLen: number): string {
  const scrubbed = scrubString(text);
  if (scrubbed.length <= maxLen) return scrubbed;
  return scrubbed.slice(0, maxLen);
}

function escapeAppleScriptString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapePowerShellString(s: string): string {
  return s.replace(/`/g, "``").replace(/"/g, '`"');
}

export function buildNotifyInvocation(
  title: string,
  body: string,
  platform: NotifyPlatform = process.platform,
): { command: string; args: string[] } | null {
  if (platform === "darwin") {
    const escBody = escapeAppleScriptString(body);
    const escTitle = escapeAppleScriptString(title);
    return {
      command: "osascript",
      args: ["-e", `display notification "${escBody}" with title "${escTitle}"`],
    };
  }
  if (platform === "linux") {
    return {
      command: "notify-send",
      args: [title, body],
    };
  }
  if (platform === "win32") {
    const escTitle = escapePowerShellString(title);
    const escBody = escapePowerShellString(body);
    const script = [
      `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;`,
      `$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);`,
      `$textNodes = $template.GetElementsByTagName('text');`,
      `$textNodes.Item(0).AppendChild($template.CreateTextNode("${escTitle}")) > $null;`,
      `$textNodes.Item(1).AppendChild($template.CreateTextNode("${escBody}")) > $null;`,
      `$toast = [Windows.UI.Notifications.ToastNotification]::new($template);`,
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('EFK').Show($toast);`,
    ].join(" ");
    return {
      command: "powershell",
      args: ["-NoProfile", "-Command", script],
    };
  }
  return null;
}

export function logNotifyFailure(ctx: Ctx, reason: string): void {
  try {
    const logPath = fpath(ctx, "notify.log");
    mkdirSync(dirname(logPath), { recursive: true });
    const line = JSON.stringify({
      ts: ctx.now().toISOString(),
      ok: false,
      reason,
    });
    appendFileSync(logPath, `${line}\n`, "utf8");
  } catch {
    // Non-throwing guarantee
  }
}

export function notify(
  ctx: Ctx,
  title: string,
  body: string,
  opts?: NotifyOptions,
): boolean {
  try {
    const env = opts?.env ?? process.env;
    if (env.EFK_NOTIFY === "off") return false;

    const cappedTitle = scrubAndCap(title, MAX_NOTIFY_TITLE_LEN);
    const cappedBody = scrubAndCap(body, MAX_NOTIFY_BODY_LEN);
    const platform = opts?.platform ?? process.platform;
    const invocation = buildNotifyInvocation(cappedTitle, cappedBody, platform);

    if (!invocation) {
      logNotifyFailure(ctx, `unsupported platform: ${platform}`);
      return false;
    }

    const res = spawnSync(invocation.command, invocation.args, {
      stdio: "pipe",
      env: env as NodeJS.ProcessEnv,
    });

    if (res.error) {
      logNotifyFailure(ctx, res.error.message);
      return false;
    }

    if (res.status !== 0) {
      const stderr = res.stderr ? res.stderr.toString().trim() : "";
      logNotifyFailure(ctx, `exit ${res.status}${stderr ? `: ${stderr}` : ""}`);
      return false;
    }

    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logNotifyFailure(ctx, reason);
    return false;
  }
}
