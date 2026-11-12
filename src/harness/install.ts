import { sha256 } from "../hash";
import { EfkError } from "../errors";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export type Capability = "guard" | "role_skill" | "subagent" | "durable" | "board" | "ask" | "notify" | "model_env";

export type Integration = {
  id: string;
  capability: Capability;
  files(root: string): { path: string; content: string }[];
};

export type HarnessAdapter = {
  id: string;
  capabilities(): Capability[];
  integrations: readonly Integration[];
};

type OwnedMarkerFile = {
  path: string;
  kind: "marker";
  begin: string;
  end: string;
  existed: boolean;
  previous: string;
  sha256: string;
};

type OwnedJsonFile = {
  path: string;
  kind: "json";
  keys: string[];
  previous: Record<string, { existed: boolean; value: unknown }>;
  existed: boolean;
  sha256: string;
};

type OwnedWholeFile = {
  path: string;
  kind: "whole";
  existed: boolean;
  sha256: string;
};

type OwnedFile = OwnedMarkerFile | OwnedJsonFile | OwnedWholeFile;

type ManifestInstall = {
  adapter: string;
  integration: string;
  files: OwnedFile[];
};

type Manifest = {
  version: 1;
  installs: ManifestInstall[];
};

export type InstallStatus = "installed" | "missing" | "drifted";

export const REGISTERED_HARNESS_ADAPTERS: readonly HarnessAdapter[] = [
  {
    id: "antigravity",
    capabilities: () => ["model_env"],
    integrations: [],
  },
  {
    id: "claude-code",
    capabilities: () => ["model_env"],
    integrations: [],
  },
  {
    id: "codex",
    capabilities: () => ["model_env"],
    integrations: [],
  },
  {
    id: "pi",
    capabilities: () => ["model_env"],
    integrations: [],
  },
] as const;

const MANIFEST_PATH = [".factory", "harness.json"];

const markerTokens = (path: string, integration: string): { begin: string; end: string } => {
  const ext = extname(path).toLowerCase();
  if (ext === ".md") {
    return {
      begin: `<!-- efk:harness:${integration} begin -->`,
      end: `<!-- efk:harness:${integration} end -->`,
    };
  }
  return {
    begin: `# efk:harness:${integration} begin`,
    end: `# efk:harness:${integration} end`,
  };
};

const readManifest = (root: string): Manifest => {
  const p = join(root, ...MANIFEST_PATH);
  if (!existsSync(p)) return { version: 1, installs: [] };
  const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<Manifest>;
  if (raw.version !== 1 || !Array.isArray(raw.installs)) return { version: 1, installs: [] };
  return { version: 1, installs: raw.installs as ManifestInstall[] };
};

const writeManifest = (root: string, manifest: Manifest): void => {
  const p = join(root, ...MANIFEST_PATH);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(manifest, null, 2)}\n`);
};

const ensureInRepo = (root: string, relPath: string): string => {
  const abs = resolve(root, relPath);
  const rootAbs = resolve(root);
  if (!abs.startsWith(`${rootAbs}/`) && abs !== rootAbs) throw new EfkError("USAGE", `integration path escapes repo: ${relPath}`, "Use repo-relative paths only.");
  return abs;
};

const hasMarkerBlock = (content: string, begin: string, end: string): boolean => content.includes(begin) && content.includes(end) && content.indexOf(begin) < content.indexOf(end);

const upsertMarkerBlock = (current: string, begin: string, end: string, body: string): string => {
  const block = `${begin}\n${body.replace(/\n$/, "")}\n${end}`;
  if (!hasMarkerBlock(current, begin, end)) return current.length === 0 ? `${block}\n` : `${current.replace(/\n*$/, "\n\n")}${block}\n`;
  const start = current.indexOf(begin);
  const finish = current.indexOf(end, start);
  const before = current.slice(0, start);
  const after = current.slice(finish + end.length);
  const sepBefore = before.endsWith("\n") || before.length === 0 ? "" : "\n";
  const sepAfter = after.startsWith("\n") || after.length === 0 ? "" : "\n";
  return `${before}${sepBefore}${block}${sepAfter}${after}`;
};

const parseJsonObject = (raw: string, path: string): Record<string, unknown> => {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new EfkError("HARNESS_FILE_CONFLICT", `${path} must be a JSON object`, "Use an object-shaped JSON file for this integration.");
  return parsed as Record<string, unknown>;
};

const writeIfChanged = (path: string, next: string): boolean => {
  const prev = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (prev === next) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  return true;
};

const extKind = (path: string): "marker" | "json" | "whole" => {
  const ext = extname(path).toLowerCase();
  if (ext === ".md" || ext === ".toml" || ext === ".yaml" || ext === ".yml") return "marker";
  if (ext === ".json") return "json";
  return "whole";
};

const findAdapter = (id: string, adapters: readonly HarnessAdapter[]): HarnessAdapter => {
  const adapter = adapters.find((x) => x.id === id);
  if (!adapter) throw new EfkError("ADAPTER_UNKNOWN", `unknown harness adapter: ${id}`, "Use a registered adapter id or `none`.");
  return adapter;
};

const integrationById = (adapter: HarnessAdapter, only?: string): Integration[] => {
  if (!only) return [...adapter.integrations];
  const hit = adapter.integrations.find((x) => x.id === only);
  if (!hit) throw new EfkError("USAGE", `unknown integration '${only}' for harness '${adapter.id}'`, "Use --only with an integration id listed by `efk harness --json`.");
  return [hit];
};

const installedKeysForPath = (manifest: Manifest, path: string): Set<string> => {
  const out = new Set<string>();
  for (const install of manifest.installs) {
    for (const f of install.files) {
      if (f.kind !== "json" || f.path !== path) continue;
      for (const key of f.keys) out.add(key);
    }
  }
  return out;
};

export function installHarness(root: string, opts: { harness: string; only?: string; dryRun?: boolean; adapters?: readonly HarnessAdapter[] }): { harness: string; changed: number; installs: number } {
  const adapters = opts.adapters ?? REGISTERED_HARNESS_ADAPTERS;
  const adapter = findAdapter(opts.harness, adapters);
  const integrations = integrationById(adapter, opts.only);
  const manifest = readManifest(root);
  let changed = 0;

  for (const integration of integrations) {
    const files: OwnedFile[] = [];
    for (const target of integration.files(root)) {
      const abs = ensureInRepo(root, target.path);
      const rel = target.path;
      const kind = extKind(rel);

      if (kind === "marker") {
        const { begin, end } = markerTokens(rel, integration.id);
        const existed = existsSync(abs);
        const current = existed ? readFileSync(abs, "utf8") : "";
        if (existed && current.trim().length > 0 && !hasMarkerBlock(current, begin, end)) {
          throw new EfkError("HARNESS_FILE_CONFLICT", `${rel} has unmarked content; refusing to overwrite`, "Move your content or add the expected marker block first.");
        }
        const next = upsertMarkerBlock(current, begin, end, target.content);
        if (!opts.dryRun && writeIfChanged(abs, next)) changed += 1;
        files.push({ path: rel, kind: "marker", begin, end, existed, previous: current, sha256: sha256(next) });
        continue;
      }

      if (kind === "json") {
        const desired = parseJsonObject(target.content, rel);
        const desiredKeys = Object.keys(desired);
        const existed = existsSync(abs);
        const current = existed ? parseJsonObject(readFileSync(abs, "utf8"), rel) : {};
        const previous: Record<string, { existed: boolean; value: unknown }> = {};
        const ownedKeys = installedKeysForPath(manifest, rel);

        for (const key of desiredKeys) {
          const keyExists = Object.hasOwn(current, key);
          const curVal = current[key];
          const nextVal = desired[key];
          previous[key] = { existed: keyExists, value: curVal };
          if (keyExists && !isDeepStrictEqual(curVal, nextVal) && !ownedKeys.has(key)) {
            throw new EfkError("HARNESS_FILE_CONFLICT", `${rel} key '${key}' already has non-efk content`, "Choose a different integration target or remove the conflicting key first.");
          }
          current[key] = nextVal;
        }

        const next = `${JSON.stringify(current, null, 2)}\n`;
        if (!opts.dryRun && writeIfChanged(abs, next)) changed += 1;
        files.push({ path: rel, kind: "json", keys: desiredKeys, previous, existed, sha256: sha256(next) });
        continue;
      }

      const existed = existsSync(abs);
      const next = target.content.endsWith("\n") ? target.content : `${target.content}\n`;
      if (!opts.dryRun && writeIfChanged(abs, next)) changed += 1;
      files.push({ path: rel, kind: "whole", existed, sha256: sha256(next) });
    }

    manifest.installs = manifest.installs.filter((x) => !(x.adapter === adapter.id && x.integration === integration.id));
    manifest.installs.push({ adapter: adapter.id, integration: integration.id, files });
  }

  if (!opts.dryRun) writeManifest(root, manifest);
  return { harness: adapter.id, changed, installs: integrations.length };
}

export function uninstallHarness(root: string, opts: { harness: string; only?: string; dryRun?: boolean; adapters?: readonly HarnessAdapter[] }): { harness: string; changed: number; removed: number } {
  const adapters = opts.adapters ?? REGISTERED_HARNESS_ADAPTERS;
  const adapter = findAdapter(opts.harness, adapters);
  const manifest = readManifest(root);
  const removeIds = new Set(integrationById(adapter, opts.only).map((x) => x.id));
  const installs = manifest.installs.filter((x) => x.adapter === adapter.id && removeIds.has(x.integration));
  let changed = 0;

  for (const install of installs) {
    for (const f of install.files) {
      const abs = ensureInRepo(root, f.path);
      if (!existsSync(abs)) continue;
      if (f.kind === "marker") {
        const next = f.previous;
        if (opts.dryRun) continue;
        if (next.length === 0 && !f.existed) {
          rmSync(abs, { force: true });
          changed += 1;
          continue;
        }
        if (writeIfChanged(abs, next)) changed += 1;
        continue;
      }
      if (f.kind === "json") {
        const current = parseJsonObject(readFileSync(abs, "utf8"), f.path);
        for (const key of f.keys) {
          const prev = f.previous[key];
          if (!prev) continue;
          if (prev.existed) current[key] = prev.value;
          else delete current[key];
        }
        const keys = Object.keys(current);
        const next = keys.length === 0 && !f.existed ? "" : `${JSON.stringify(current, null, 2)}\n`;
        if (opts.dryRun) continue;
        if (next === "") {
          rmSync(abs, { force: true });
          changed += 1;
        } else if (writeIfChanged(abs, next)) changed += 1;
        continue;
      }
      if (opts.dryRun) continue;
      if (!f.existed) {
        rmSync(abs, { force: true });
        changed += 1;
      }
    }
  }

  if (!opts.dryRun) {
    manifest.installs = manifest.installs.filter((x) => !(x.adapter === adapter.id && removeIds.has(x.integration)));
    writeManifest(root, manifest);
  }
  return { harness: adapter.id, changed, removed: installs.length };
}

export function harnessInstallStatus(root: string, adapters: readonly HarnessAdapter[] = REGISTERED_HARNESS_ADAPTERS): { harness: string; integration: string; status: InstallStatus }[] {
  const manifest = readManifest(root);
  const rows: { harness: string; integration: string; status: InstallStatus }[] = [];
  for (const adapter of adapters) {
    for (const integration of adapter.integrations) {
      const found = manifest.installs.find((x) => x.adapter === adapter.id && x.integration === integration.id);
      if (!found) {
        rows.push({ harness: adapter.id, integration: integration.id, status: "missing" });
        continue;
      }
      let drifted = false;
      for (const file of found.files) {
        const abs = ensureInRepo(root, file.path);
        if (!existsSync(abs)) {
          drifted = true;
          break;
        }
        const current = readFileSync(abs);
        if (sha256(current) !== file.sha256) {
          drifted = true;
          break;
        }
      }
      rows.push({ harness: adapter.id, integration: integration.id, status: drifted ? "drifted" : "installed" });
    }
  }
  return rows;
}

export function harnessDriftFindings(root: string): { level: "WARN"; code: "HARNESS_INTEGRATION_DRIFT"; message: string }[] {
  const manifest = readManifest(root);
  const out: { level: "WARN"; code: "HARNESS_INTEGRATION_DRIFT"; message: string }[] = [];
  for (const install of manifest.installs) {
    for (const file of install.files) {
      const abs = ensureInRepo(root, file.path);
      if (!existsSync(abs)) {
        out.push({
          level: "WARN",
          code: "HARNESS_INTEGRATION_DRIFT",
          message: `harness ${install.adapter}/${install.integration}: ${file.path} is missing`,
        });
        continue;
      }
      const current = readFileSync(abs);
      if (sha256(current) !== file.sha256) {
        out.push({
          level: "WARN",
          code: "HARNESS_INTEGRATION_DRIFT",
          message: `harness ${install.adapter}/${install.integration}: ${file.path} differs from installed content`,
        });
      }
    }
  }
  return out;
}
