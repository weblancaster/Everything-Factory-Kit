import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notify, buildNotifyInvocation } from "../src/notify";
import { buildPendingNotification, runNotify, readNotifyState } from "../src/commands/notify";
import { runDaemonTick } from "../src/commands/daemon";
import { validateConfig } from "../src/config";
import { mkCtx } from "./helpers";
import { init } from "../src/commands/init";
import { planAdd } from "../src/commands/plan";
import { fpath } from "../src/ctx";

function makeDraft(opts: {
  approval?: string;
  releaseCmd?: string;
  notify?: {
    enabled?: boolean;
    quiet_hours?: string;
    digest?: string;
    digest_at?: string;
  };
} = {}): string {
  const approval = opts.approval ?? "tty";
  const releaseCmd = opts.releaseCmd ?? "true";
  let notifyYaml = "";
  if (opts.notify) {
    notifyYaml = `
notify:
  enabled: ${opts.notify.enabled ?? true}
  ${opts.notify.quiet_hours ? `quiet_hours: "${opts.notify.quiet_hours}"` : ""}
  ${opts.notify.digest ? `digest: "${opts.notify.digest}"` : ""}
  ${opts.notify.digest_at ? `digest_at: "${opts.notify.digest_at}"` : ""}
`;
  }
  return `name: software
index: |
  # Software factory
approval: ${approval}
roles:
  - id: tech-lead
    stage: PLAN
    env_allow: [PATH]
  - id: engineer
    stage: PRODUCE
    env_allow: [PATH]
  - id: reviewer
    stage: VERIFY
    env_allow: [PATH]
  - id: releaser
    stage: RELEASE
    env_allow: [PATH]
checks:
  - id: test-check
    kind: script
    command: "true"
release:
  command: "${releaseCmd}"
${notifyYaml}
`;
}

function makeFakeBinDir(ctx: ReturnType<typeof mkCtx>): string {
  const binDir = join(ctx.root, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  return binDir;
}

function writeFakeTool(binDir: string, name: string, scriptContent: string): void {
  const p = join(binDir, name);
  writeFileSync(p, scriptContent, "utf8");
  chmodSync(p, 0o755);
}

describe("OS notifications (self-59)", () => {
  test("AC-1: EFK_NOTIFY=off disables notification process spawn and returns false; with EFK_NOTIFY unset fake tool is still invoked", () => {
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    const callsLog = join(ctx.root, "calls.log");

    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "notify-send:$*" >> "${callsLog}"\nexit 0\n`,
    );

    const offEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: "off" };
    const offOk = notify(ctx, "Title", "Body", { platform: "linux", env: offEnv });
    expect(offOk).toBe(false);
    expect(existsSync(callsLog)).toBe(false);
    expect(existsSync(fpath(ctx, "notify.log"))).toBe(false);

    const onEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };
    const onOk = notify(ctx, "Title", "Body", { platform: "linux", env: onEnv });
    expect(onOk).toBe(true);
    expect(readFileSync(callsLog, "utf8")).toContain("notify-send:Title Body");
  });

  test("AC-1: Per-OS command: with an injectable platform and fake osascript / notify-send / powershell on PATH, notify() invokes the right tool with title and body as arguments (no shell string); shown by named tests", () => {
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    const callsLog = join(ctx.root, "calls.log");

    // Fake osascript
    writeFakeTool(
      binDir,
      "osascript",
      `#!/bin/sh\necho "osascript:$*" >> "${callsLog}"\nexit 0\n`,
    );
    // Fake notify-send
    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "notify-send:$*" >> "${callsLog}"\nexit 0\n`,
    );
    // Fake powershell
    writeFakeTool(
      binDir,
      "powershell",
      `#!/bin/sh\necho "powershell:$*" >> "${callsLog}"\nexit 0\n`,
    );

    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };

    // 1. darwin platform -> osascript
    const darwinOk = notify(ctx, "Test Title", "Test Body", { platform: "darwin", env });
    expect(darwinOk).toBe(true);

    // 2. linux platform -> notify-send
    const linuxOk = notify(ctx, "Linux Title", "Linux Body", { platform: "linux", env });
    expect(linuxOk).toBe(true);

    // 3. win32 platform -> powershell
    const winOk = notify(ctx, "Win Title", "Win Body", { platform: "win32", env });
    expect(winOk).toBe(true);

    const log = readFileSync(callsLog, "utf8");
    expect(log).toContain("osascript:-e display notification \"Test Body\" with title \"Test Title\"");
    expect(log).toContain("notify-send:Linux Title Linux Body");
    expect(log).toContain("powershell:-NoProfile -Command");
    expect(log).toContain("Win Title");
    expect(log).toContain("Win Body");

    // Also inspect buildNotifyInvocation directly to verify argv array structure
    const darwinInv = buildNotifyInvocation("Title 1", "Body 1", "darwin");
    expect(darwinInv?.command).toBe("osascript");
    expect(darwinInv?.args).toEqual(["-e", 'display notification "Body 1" with title "Title 1"']);

    const linuxInv = buildNotifyInvocation("Title 2", "Body 2", "linux");
    expect(linuxInv?.command).toBe("notify-send");
    expect(linuxInv?.args).toEqual(["Title 2", "Body 2"]);

    const winInv = buildNotifyInvocation("Title 3", "Body 3", "win32");
    expect(winInv?.command).toBe("powershell");
    expect(winInv?.args[0]).toBe("-NoProfile");
    expect(winInv?.args[1]).toBe("-Command");
    expect(winInv?.args[2]).toContain("Title 3");
  });

  test("AC-2: Missing tool or non-zero exit does not throw and appends a notify.log line; shown by a named test", () => {
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);

    // Non-zero exit tool
    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "fail" >&2\nexit 2\n`,
    );

    const envFailing = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };

    // Should not throw on non-zero exit
    let ok = false;
    expect(() => {
      ok = notify(ctx, "Title", "Body", { platform: "linux", env: envFailing });
    }).not.toThrow();
    expect(ok).toBe(false);

    const logPath = fpath(ctx, "notify.log");
    expect(existsSync(logPath)).toBe(true);
    let logContent = readFileSync(logPath, "utf8");
    expect(logContent).toContain('"ok":false');
    expect(logContent).toContain("exit 2");

    // Missing tool (empty PATH where tool cannot be found)
    const envMissing = { ...process.env, PATH: "/nonexistent-bin-dir", EFK_NOTIFY: undefined };
    expect(() => {
      ok = notify(ctx, "Title", "Body", { platform: "linux", env: envMissing });
    }).not.toThrow();
    expect(ok).toBe(false);

    logContent = readFileSync(logPath, "utf8");
    expect(logContent).toContain('"ok":false');
  });

  test("AC-3: Dedupe: efk notify sends once per new pending item, not again on the next run, and again when the item's confirm token changes; more than 3 items yields 3 + one N more; shown by named tests", async () => {
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\nexit 0\n`,
    );
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };
    const notifyOpts = { platform: "linux", env };

    // Set up a factory with chat approval
    const draft = makeDraft({ approval: "chat" });
    const draftPath = join(ctx.root, "draft.yaml");
    writeFileSync(draftPath, draft, "utf8");
    init(ctx, draftPath);

    // Add a plan
    const planFile = join(ctx.root, "p1.yaml");
    writeFileSync(
      planFile,
      `id: p1
tasks:
  - id: t1
    description: task one
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
      "utf8",
    );
    planAdd(ctx, planFile);

    // First run of notify: should notify this new plan item
    const res1 = await runNotify(ctx, { notifyOpts });
    expect(res1.ok).toBe(true);
    expect(res1.new_items).toBe(1);
    expect(res1.sent).toBe(1);

    // Next run of notify: item already seen, should send 0
    const res2 = await runNotify(ctx, { notifyOpts });
    expect(res2.ok).toBe(true);
    expect(res2.new_items).toBe(0);
    expect(res2.sent).toBe(0);

    // Now revise the plan file so its content and confirm token changes
    writeFileSync(
      planFile,
      `id: p1
tasks:
  - id: t1
    description: task one revised
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
      "utf8",
    );
    planAdd(ctx, planFile);

    // Third run of notify: confirm changed, should notify again
    const res3 = await runNotify(ctx, { notifyOpts });
    expect(res3.ok).toBe(true);
    expect(res3.new_items).toBe(1);
    expect(res3.sent).toBe(1);

    // Test cap: more than 3 items yields 3 + one "N more"
    // Add 4 more distinct plans
    for (let i = 2; i <= 5; i++) {
      const pFile = join(ctx.root, `p${i}.yaml`);
      writeFileSync(
        pFile,
        `id: p${i}
tasks:
  - id: t${i}
    description: task ${i}
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
        "utf8",
      );
      planAdd(ctx, pFile);
    }

    const res4 = await runNotify(ctx, { notifyOpts });
    expect(res4.ok).toBe(true);
    expect(res4.new_items).toBe(4);
    // 3 individual items + 1 "1 more waiting" notification = 4 notifications sent
    expect(res4.sent).toBe(4);

    // After that, all are seen
    const res5 = await runNotify(ctx, { notifyOpts });
    expect(res5.new_items).toBe(0);
    expect(res5.sent).toBe(0);
  });

  test("AC-4: Safety: notification text is scrubbed and never contains a confirm token or an efk command; shown by a named test", async () => {
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    const notificationsLog = join(ctx.root, "notes.log");

    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "$1 ||| $2" >> "${notificationsLog}"\nexit 0\n`,
    );
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };
    const notifyOpts = { platform: "linux", env };

    // Factory with chat approval
    const draft = makeDraft({ approval: "chat" });
    const draftPath = join(ctx.root, "draft.yaml");
    writeFileSync(draftPath, draft, "utf8");
    init(ctx, draftPath);

    // Direct notify test with secret to ensure scrubAndCap scrubs
    notify(ctx, "Secret title sk-123456789012345678", "Secret body with ghp_01234567890123456789 here", notifyOpts);

    const directContent = readFileSync(notificationsLog, "utf8");
    expect(directContent).not.toContain("ghp_01234567890123456789");
    expect(directContent).not.toContain("sk-123456789012345678");
    expect(directContent).toContain("[REDACTED]");

    // Build a role-style summary containing command text and a confirm token.
    const roleItem = {
      kind: "role" as const,
      id: "engineer",
      summary: "prompt changed (see `efk roles diff engineer`); run efk roles diff engineer now; token abc123",
      confirm: "abc123",
      command: "efk roles approve engineer --confirm abc123",
    };
    const pendingNote = buildPendingNotification(roleItem);
    expect(pendingNote.body).not.toContain("efk ");
    expect(pendingNote.body).not.toContain("abc123");
    expect(pendingNote.body).not.toContain("--confirm");

    // Now test pending notifications via runNotify
    const planFile = join(ctx.root, "safe-plan.yaml");
    writeFileSync(
      planFile,
      `id: safe-plan
tasks:
  - id: task-one
    description: clean task description
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
      "utf8",
    );
    planAdd(ctx, planFile);

    await runNotify(ctx, { notifyOpts });

    const content = readFileSync(notificationsLog, "utf8");
    expect(content).toContain("Open your AI session and say: show pending");
    expect(content).not.toContain("--confirm");
    expect(content).not.toContain("efk ");
  });

  test("AC-5: Quiet hours suppress sending and items are sent after; digest daily sends one summary; bad notify config gives CONFIG_INVALID; shown by named tests", async () => {
    // 1. Config validation: bad values give CONFIG_INVALID
    const badQuietDraft = makeDraft({ notify: { quiet_hours: "25-30" } });
    const valQuiet = validateConfig(Bun.YAML.parse(badQuietDraft));
    expect(valQuiet.problems.some((p) => p.code === "CONFIG_INVALID")).toBe(true);

    const badDigestDraft = makeDraft({ notify: { digest: "weekly" } });
    const valDigest = validateConfig(Bun.YAML.parse(badDigestDraft));
    expect(valDigest.problems.some((p) => p.code === "CONFIG_INVALID")).toBe(true);

    const badDigestAtDraft = makeDraft({ notify: { digest_at: "25:70" } });
    const valDigestAt = validateConfig(Bun.YAML.parse(badDigestAtDraft));
    expect(valDigestAt.problems.some((p) => p.code === "CONFIG_INVALID")).toBe(true);

    // 2. Quiet hours: suppress sending, items stay unseen until after
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    const notificationsLog = join(ctx.root, "quiet.log");

    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "$1 ||| $2" >> "${notificationsLog}"\nexit 0\n`,
    );
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, EFK_NOTIFY: undefined };
    const notifyOpts = { platform: "linux", env };

    // Factory with quiet_hours: "22-08"
    const validDraft = makeDraft({
      approval: "chat",
      notify: {
        enabled: true,
        quiet_hours: "22-08",
        digest: "daily",
        digest_at: "09:00",
      },
    });
    const draftPath = join(ctx.root, "draft.yaml");
    writeFileSync(draftPath, validDraft, "utf8");
    init(ctx, draftPath);

    const planFile = join(ctx.root, "plan.yaml");
    writeFileSync(
      planFile,
      `id: plan-quiet
tasks:
  - id: t1
    description: task one
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
      "utf8",
    );
    planAdd(ctx, planFile);

    // During quiet hours (e.g. 23:00)
    ctx.now = () => new Date("2026-11-10T23:00:00");
    const quietRes = await runNotify(ctx, { notifyOpts });
    expect(quietRes.quiet_hours_active).toBe(true);
    expect(quietRes.sent).toBe(0);
    // Notify log should not exist or be empty
    expect(existsSync(notificationsLog)).toBe(false);

    // State should still have seen empty (items stay unseen until after quiet hours)
    const stateDuring = readNotifyState(ctx);
    expect(stateDuring.seen.length).toBe(0);

    // After quiet hours (e.g. 10:00 next day)
    ctx.now = () => new Date("2026-11-11T10:00:00");
    const activeRes = await runNotify(ctx, { notifyOpts });
    expect(activeRes.quiet_hours_active).toBeFalsy();
    // Daily digest sends only one summary notification.
    expect(activeRes.new_items).toBe(1);
    expect(activeRes.sent).toBe(1);

    expect(existsSync(notificationsLog)).toBe(true);
    const afterContent = readFileSync(notificationsLog, "utf8").trim().split("\n");
    expect(afterContent.length).toBe(1);
    expect(afterContent[0]).toContain("EFK: daily digest");
    expect(afterContent[0]).toContain("1 items waiting");
    expect(afterContent[0]).not.toContain("plan waiting");
  });

  test("AC-6: Daemon tick runs the notify step; docs/reference.md states approvals are never taken from notifications; START-HERE has the --test step; shown by a named test and file:line", async () => {
    // 1. Daemon tick runs the notify step
    const ctx = mkCtx();
    const binDir = makeFakeBinDir(ctx);
    const notificationsLog = join(ctx.root, "daemon-tick-notes.log");

    writeFakeTool(
      binDir,
      "notify-send",
      `#!/bin/sh\necho "$1 ||| $2" >> "${notificationsLog}"\nexit 0\n`,
    );
    // Also provide fake osascript/powershell in case of running platform
    writeFakeTool(
      binDir,
      "osascript",
      `#!/bin/sh\necho "$1 ||| $2" >> "${notificationsLog}"\nexit 0\n`,
    );

    const oldPath = process.env.PATH;
    const oldNotify = process.env.EFK_NOTIFY;
    process.env.PATH = `${binDir}:${oldPath}`;
    delete process.env.EFK_NOTIFY;

    try {
      const draft = makeDraft({ approval: "chat" });
      const draftPath = join(ctx.root, "draft.yaml");
      writeFileSync(draftPath, draft, "utf8");
      init(ctx, draftPath);

      // Add a plan
      const planFile = join(ctx.root, "daemon-plan.yaml");
      writeFileSync(
        planFile,
        `id: daemon-plan
tasks:
  - id: daemon-task
    description: daemon test task
    role: engineer
    rubric:
      - id: r1
        criterion: pass
`,
        "utf8",
      );
      planAdd(ctx, planFile);

      // Run daemon tick
      const tickResult = await runDaemonTick(ctx);
      expect(tickResult.errors.filter((e) => e.step === "notify").length).toBe(0);

      // Verify that notify was executed by checking notify-state.json
      const state = readNotifyState(ctx);
      expect(state.seen.length).toBeGreaterThan(0);
    } finally {
      process.env.PATH = oldPath;
      if (oldNotify === undefined) delete process.env.EFK_NOTIFY;
      else process.env.EFK_NOTIFY = oldNotify;
    }

    // 2. docs/reference.md states approvals are never taken from notifications
    const refDoc = readFileSync(join(import.meta.dir, "../docs/reference.md"), "utf8");
    expect(refDoc).toContain("Approvals are never taken from notifications");

    // 3. START-HERE.md has the efk notify --test step
    const startHere = readFileSync(join(import.meta.dir, "../START-HERE.md"), "utf8");
    expect(startHere).toContain("efk notify --test");
  });
});
