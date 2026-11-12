import pkg from "../../package.json";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { basename, isAbsolute, join, resolve } from "node:path";
import { EfkError } from "../errors";

export type InstallSelfResult = {
  path: string;
  version: string;
  sha256: string;
  changed: boolean;
  on_path: boolean;
  quarantined: boolean;
};

const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

const samePath = (a: string, b: string): boolean =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

function defaultInstallDir(): string {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(local, "efk", "bin");
  }
  return join(homedir(), ".efk", "bin");
}

function targetName(): string {
  return process.platform === "win32" ? "efk.exe" : "efk";
}

function resolveSourcePath(env: NodeJS.ProcessEnv): string {
  const forced = env.EFK_INSTALL_SELF_SOURCE?.trim();
  if (forced) {
    if (!isAbsolute(forced)) throw new EfkError("USAGE", "EFK_INSTALL_SELF_SOURCE must be an absolute path.", "Set EFK_INSTALL_SELF_SOURCE to an absolute file path.");
    if (!existsSync(forced)) throw new EfkError("INSTALL_SELF_SOURCE", `source binary does not exist: ${forced}`, "Set EFK_INSTALL_SELF_SOURCE to a built efk binary path.");
    return forced;
  }

  const execBase = basename(process.execPath).toLowerCase();
  if (execBase === "bun" || execBase === "bun.exe") {
    throw new EfkError("INSTALL_SELF_SOURCE", "install-self requires a built efk binary when running from source.", "Run `bun run build:bin`, then run `efk install-self`.");
  }

  return process.execPath;
}

function isOnPath(dir: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env.PATH;
  if (!raw) return false;
  return raw.split(delimiter).map((entry) => entry.trim()).filter(Boolean).some((entry) => samePath(entry, dir));
}

function clearQuarantine(targetPath: string): boolean {
  if (process.platform !== "darwin") return false;
  const res = spawnSync("xattr", ["-d", "com.apple.quarantine", targetPath], { encoding: "utf8" });
  if ((res.status ?? 1) === 0) return false;
  const errText = `${res.stderr ?? ""}\n${res.stdout ?? ""}`;
  if (/No such xattr|does not have an attribute/.test(errText)) return false;
  return true;
}

export function installSelf(opts: { dir?: string; env?: NodeJS.ProcessEnv } = {}): InstallSelfResult {
  const env = opts.env ?? process.env;
  const sourcePath = resolveSourcePath(env);
  const targetDir = resolve(opts.dir ?? defaultInstallDir());
  const targetPath = join(targetDir, targetName());

  const sourceSha = sha256File(sourcePath);
  let changed = true;

  mkdirSync(targetDir, { recursive: true });

  if (existsSync(targetPath)) {
    const targetSha = sha256File(targetPath);
    if (targetSha === sourceSha) changed = false;
  }

  if (changed) {
    const tmpPath = join(targetDir, `.efk-install-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
    try {
      const bytes = readFileSync(sourcePath);
      writeFileSync(tmpPath, bytes, { mode: 0o755 });
      const fd = openSync(tmpPath, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmpPath, 0o755);
      renameSync(tmpPath, targetPath);
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
  }

  const mode = statSync(targetPath).mode;
  if ((mode & 0o111) === 0) chmodSync(targetPath, mode | 0o755);

  const quarantined = clearQuarantine(targetPath);

  return {
    path: targetPath,
    version: pkg.version,
    sha256: sourceSha,
    changed,
    on_path: isOnPath(targetDir, env),
    quarantined,
  };
}
