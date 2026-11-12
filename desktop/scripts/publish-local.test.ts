import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishLocal, type Deps, type CommandResult } from "./publish-local";

function temp(): string {
  return mkdtempSync(join(tmpdir(), "efk-publish-"));
}

function makeDeps(root: string): Deps & { writes: string[]; commands: string[]; failStep?: string; livePid?: number; sha?: string } {
  const writes: string[] = [];
  const commands: string[] = [];
  const base: Deps & { writes: string[]; commands: string[]; failStep?: string; livePid?: number; sha?: string } = {
    writes,
    commands,
    pid: 999,
    run(cmd, args, cwd, env): CommandResult {
      const key = `${cmd} ${args.join(" ")}`;
      commands.push(`${cwd ?? ""}::${key}`);
      if (base.failStep && key.includes(base.failStep)) return { status: 2, stdout: "", stderr: "bad" };
      if (key.includes("remote get-url origin")) return { status: 0, stdout: "https://example/repo.git\n", stderr: "" };
      if (key.includes("rev-parse HEAD")) return { status: 0, stdout: (base.sha ?? "a".repeat(40)) + "\n", stderr: "" };
      if (key.includes("rev-list --count HEAD")) return { status: 0, stdout: "42\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    exists: existsSync,
    read: (p) => readFileSync(p, "utf8"),
    write: (p, body, opts) => {
      mkdirSync(dirname(p), { recursive: true });
      if (opts?.flag === "wx" && existsSync(p)) throw new Error("EEXIST");
      writeFileSync(p, body);
      writes.push(p);
    },
    append: (p, body) => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body, { flag: "a" });
      writes.push(p);
    },
    mkdir: (p) => mkdirSync(p, { recursive: true }),
    rename: (from, to) => {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(from));
      try {
        unlinkSync(from);
      } catch {}
      writes.push(to);
    },
    rm: (p) => rmSync(p, { recursive: true, force: true }),
    readdir: () => [],
    statMtime: () => Date.now(),
    copyDir: (_src, dst) => {
      mkdirSync(join(dst, "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(dst, "Contents", "MacOS", "efk"), "bin");
      writes.push(dst);
    },
    sha256: () => "f".repeat(64),
    nowIso: () => "2025-01-01T00:00:00.000Z",
    isPidAlive: (pid) => pid === base.livePid,
  };
  return base;
}

test("AC-9: no enabled marker exits 0 and writes nothing", () => {
  const root = temp();
  process.env.HOME = root;
  delete process.env.EFK_UPDATE_FEED;
  const deps = makeDeps(root);
  const code = publishLocal([], deps, root);
  expect(code).toBe(0);
  expect(deps.commands.length).toBe(0);
});

test("AC-9/10/11: success writes build + latest, skipped when up-to-date, lock pending behavior", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  const first = publishLocal([], deps, root);
  expect(first).toBe(0);
  const latest = JSON.parse(readFileSync(join(feed, "latest.json"), "utf8")) as any;
  expect(latest.build_num).toBe(42);
  expect(latest.sha).toBe("a".repeat(40));
  expect(latest.efk_sha256).toBe("f".repeat(64));
  expect(latest.app_path).toContain("builds/42-aaaaaaa/EFK.app");

  const second = publishLocal([], deps, root);
  expect(second).toBe(0);
  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain("SKIPPED_UP_TO_DATE");

  writeFileSync(join(feed, "publish.lock"), "123");
  deps.livePid = 123;
  const locked = publishLocal([], deps, root);
  expect(locked).toBe(0);
  expect(existsSync(join(feed, "pending"))).toBeTrue();

  expect(deps.commands.some((x) => x.includes("::git remote get-url origin"))).toBeTrue();
  expect(deps.commands.some((x) => x.includes("git -C") || x.includes(" clone "))).toBeTrue();
});

test("AC-9: failing build logs FAILED and keeps latest.json unchanged", () => {
  const root = temp();
  const feed = join(root, ".efk", "updates");
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(feed, "enabled"), "");
  process.env.HOME = root;
  process.env.EFK_UPDATE_FEED = feed;

  const deps = makeDeps(root);
  expect(publishLocal([], deps, root)).toBe(0);
  const before = readFileSync(join(feed, "latest.json"), "utf8");

  const deps2 = makeDeps(root);
  deps2.sha = "b".repeat(40);
  deps2.failStep = "tauri:build";
  const code = publishLocal([], deps2, root);
  expect(code).toBe(1);
  const after = readFileSync(join(feed, "latest.json"), "utf8");
  expect(after).toBe(before);
  const log = readFileSync(join(feed, "publish.log"), "utf8");
  expect(log).toContain("FAILED");
});
