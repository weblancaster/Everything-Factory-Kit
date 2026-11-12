import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { parseYaml } from "./config";
import { EfkError } from "./errors";

export type UserAutonomyDefault = "on" | "off";

export type EffectiveUserConfig = {
  path: string;
  model: string | null;
  modelSource: "env" | `user:${string}` | "default";
  autonomyDefault: UserAutonomyDefault;
  autonomyDefaultSource: `user:${string}` | "default";
};

function trimEnv(name: string): string | null {
  const raw = process.env[name];
  if (raw === undefined) return null;
  const value = raw.trim();
  return value.length > 0 ? value : null;
}

export function resolveUserConfigPath(): string {
  const fromOverride = trimEnv("EFK_USER_CONFIG");
  if (fromOverride) return resolve(fromOverride);

  const xdg = trimEnv("XDG_CONFIG_HOME");
  if (xdg) return resolve(join(xdg, "efk", "config.yaml"));

  const home = trimEnv("HOME") ?? os.homedir();
  return resolve(join(home, ".config", "efk", "config.yaml"));
}

function invalid(path: string, message: string): never {
  throw new EfkError("CONFIG_INVALID", `user config ${path}: ${message}`, `Fix ${path}. Allowed keys: model, autonomy.default.`);
}

function parseUserConfig(path: string, text: string): { model?: string; autonomyDefault?: UserAutonomyDefault } {
  const raw = parseYaml(text, path);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid(path, "must be a YAML mapping");

  const rec = raw as Record<string, unknown>;
  const topLevel = new Set(["model", "autonomy"]);
  for (const key of Object.keys(rec)) {
    if (!topLevel.has(key)) invalid(path, `unknown key ${key}`);
  }

  let model: string | undefined;
  if ("model" in rec) {
    if (typeof rec.model !== "string" || rec.model.trim() === "") invalid(path, "model must be a non-empty string");
    model = rec.model.trim();
  }

  let autonomyDefault: UserAutonomyDefault | undefined;
  if ("autonomy" in rec) {
    if (typeof rec.autonomy !== "object" || rec.autonomy === null || Array.isArray(rec.autonomy)) invalid(path, "autonomy must be a mapping");
    const autonomy = rec.autonomy as Record<string, unknown>;
    const allowed = new Set(["default"]);
    for (const key of Object.keys(autonomy)) {
      if (!allowed.has(key)) invalid(path, `unknown key autonomy.${key}`);
    }
    if ("default" in autonomy) {
      if (autonomy.default !== "on" && autonomy.default !== "off") invalid(path, "autonomy.default must be on or off");
      autonomyDefault = autonomy.default;
    }
  }

  return { model, autonomyDefault };
}

export function loadEffectiveUserConfig(): EffectiveUserConfig {
  const path = resolveUserConfigPath();
  const userSource = `user:${path}` as const;
  const hasFile = existsSync(path);
  const parsed = hasFile ? parseUserConfig(path, readFileSync(path, "utf8")) : {};

  const envModel = trimEnv("EFK_MODEL");
  const model = envModel ?? parsed.model ?? null;
  const modelSource: EffectiveUserConfig["modelSource"] = envModel ? "env" : (parsed.model ? userSource : "default");

  const autonomyDefault = parsed.autonomyDefault ?? "off";
  const autonomyDefaultSource: EffectiveUserConfig["autonomyDefaultSource"] = parsed.autonomyDefault ? userSource : "default";

  return {
    path,
    model,
    modelSource,
    autonomyDefault,
    autonomyDefaultSource,
  };
}

export function loadUserModelDefault(): string | null {
  const path = resolveUserConfigPath();
  if (!existsSync(path)) return null;
  return parseUserConfig(path, readFileSync(path, "utf8")).model ?? null;
}
