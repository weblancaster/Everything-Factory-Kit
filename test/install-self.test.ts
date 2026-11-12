import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, errCode, mkCtx } from "./helpers";

const binName = process.platform === "win32" ? "efk.exe" : "efk";

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("install-self", () => {
  test("AC-1: install-self with EFK_INSTALL_SELF_SOURCE writes target binary with equal SHA, executable bit, changed true then false on second run", async () => {
    const ctx = mkCtx();
    const dir = mkdtempSync(join(tmpdir(), "efk-install-self-ac1-"));
    const source = join(dir, "source-efk");
    writeFileSync(source, Buffer.from("efk-source-ac1"));

    await withEnv({ EFK_INSTALL_SELF_SOURCE: source }, async () => {
      const first = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(first.code).toBe(0);
      const firstBody = JSON.parse(first.out) as { path: string; sha256: string; changed: boolean };
      const target = join(dir, binName);
      expect(firstBody.path).toBe(target);
      expect(firstBody.sha256).toBe(sha256(source));
      expect(firstBody.changed).toBe(true);
      expect(sha256(target)).toBe(sha256(source));

      if (process.platform !== "win32") {
        expect((statSync(target).mode & 0o111) !== 0).toBe(true);
      }

      const second = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(second.code).toBe(0);
      const secondBody = JSON.parse(second.out) as { changed: boolean };
      expect(secondBody.changed).toBe(false);
    });
  });

  test("AC-2: install-self replaces an existing target with different bytes and reports changed true", async () => {
    const ctx = mkCtx();
    const dir = mkdtempSync(join(tmpdir(), "efk-install-self-ac2-"));
    const source = join(dir, "source-efk");
    const target = join(dir, binName);
    writeFileSync(source, Buffer.from("source-bytes-ac2"));
    writeFileSync(target, Buffer.from("old-bytes"));

    await withEnv({ EFK_INSTALL_SELF_SOURCE: source }, async () => {
      const r = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(r.code).toBe(0);
      const body = JSON.parse(r.out) as { changed: boolean; sha256: string };
      expect(body.changed).toBe(true);
      expect(body.sha256).toBe(sha256(source));
      expect(sha256(target)).toBe(sha256(source));
    });
  });

  test("AC-3: install-self does not modify .zshrc, .bashrc, or .profile", async () => {
    const ctx = mkCtx();
    const home = mkdtempSync(join(tmpdir(), "efk-install-self-home-"));
    const dir = mkdtempSync(join(tmpdir(), "efk-install-self-ac3-"));
    const source = join(dir, "source-efk");
    writeFileSync(source, Buffer.from("source-ac3"));

    const zshrc = join(home, ".zshrc");
    const bashrc = join(home, ".bashrc");
    const profile = join(home, ".profile");
    writeFileSync(zshrc, "zsh-content\n");
    writeFileSync(bashrc, "bash-content\n");
    writeFileSync(profile, "profile-content\n");

    const beforeZsh = readFileSync(zshrc);
    const beforeBash = readFileSync(bashrc);
    const beforeProfile = readFileSync(profile);

    await withEnv({ EFK_INSTALL_SELF_SOURCE: source, HOME: home }, async () => {
      const r = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(r.code).toBe(0);
    });

    expect(readFileSync(zshrc)).toEqual(beforeZsh);
    expect(readFileSync(bashrc)).toEqual(beforeBash);
    expect(readFileSync(profile)).toEqual(beforeProfile);
  });

  test("AC-4: install-self from bun source without EFK_INSTALL_SELF_SOURCE fails with INSTALL_SELF_SOURCE", async () => {
    const ctx = mkCtx();
    const dir = mkdtempSync(join(tmpdir(), "efk-install-self-ac4-"));

    await withEnv({ EFK_INSTALL_SELF_SOURCE: undefined }, async () => {
      const r = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(r.code).toBe(1);
      expect(errCode(r)).toBe("INSTALL_SELF_SOURCE");
    });
  });

  test("AC-5: install-self JSON output has exactly path, version, sha256, changed, on_path, quarantined", async () => {
    const ctx = mkCtx();
    const dir = mkdtempSync(join(tmpdir(), "efk-install-self-ac5-"));
    const source = join(dir, "source-efk");
    writeFileSync(source, Buffer.from("source-ac5"));

    await withEnv({ EFK_INSTALL_SELF_SOURCE: source }, async () => {
      const r = await cli(ctx, "install-self", "--json", "--dir", dir);
      expect(r.code).toBe(0);
      const body = JSON.parse(r.out) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["path", "version", "sha256", "changed", "on_path", "quarantined"]);
    });
  });
});
