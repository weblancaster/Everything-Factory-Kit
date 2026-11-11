import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export type GuardRule = "factory-write" | "worktree-exec" | "invalid-input";

type GuardAllow = { decision: "allow" };
export type GuardDeny = { decision: "deny"; rule: GuardRule; reason: string };
export type GuardDecision = GuardAllow | GuardDeny;

type WriteAction = { action: "write"; path: string; cwd: string };
type ExecAction = { action: "exec"; argv: string[]; cwd: string };

type GuardAction = WriteAction | ExecAction;

export type GuardOptions = {
  root: string;
  worktreeDir?: string;
};

function toRepoRel(root: string, cwd: string, targetPath: string): string {
  const abs = resolve(cwd, targetPath);
  const rel = relative(root, abs);
  const normalized = rel.split(sep).join("/");
  return normalized === "" ? "." : normalized;
}

function isFactoryWriteAllowed(path: string): boolean {
  if (/^\.factory\/artifacts\/[^/]+\/.+/.test(path)) return true;
  if (/^\.factory\/runs\/[^/]+\/result\.json$/.test(path)) return true;
  return false;
}

function isInsideDir(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isEfkInvocation(argv: string[]): boolean {
  if (argv.length === 0) return false;
  const first = basename(argv[0]!);
  if (first === "efk") return true;
  if (first === "bunx" && argv[1] && basename(argv[1]) === "efk") return true;
  if (first === "bun" && argv[1] && argv[1].split(sep).join("/").endsWith("src/cli.ts")) return true;
  return false;
}

function parseCdPath(segment: string): string | null {
  const m = /^cd\s+(.+)$/.exec(segment.trim());
  if (!m) return null;
  const raw = m[1]!.trim();
  if ((raw.startsWith("\"") && raw.endsWith("\"")) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function parseExecChain(argv: string[]): Array<{ kind: "cd"; path: string } | { kind: "exec"; argv: string[] }> {
  const shell = basename(argv[0] ?? "");
  if (["sh", "bash", "zsh"].includes(shell) && ["-c", "-lc"].includes(argv[1] ?? "") && typeof argv[2] === "string") {
    return argv[2]!
      .split("&&")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => {
        const cd = parseCdPath(part);
        if (cd !== null) return { kind: "cd" as const, path: cd };
        return { kind: "exec" as const, argv: part.split(/\s+/).filter(Boolean) };
      });
  }

  if (argv.includes("&&")) {
    const segments: string[][] = [];
    let current: string[] = [];
    for (const token of argv) {
      if (token === "&&") {
        if (current.length > 0) segments.push(current);
        current = [];
        continue;
      }
      current.push(token);
    }
    if (current.length > 0) segments.push(current);
    return segments.map((segment) => {
      if (segment[0] === "cd" && segment[1]) return { kind: "cd" as const, path: segment[1] };
      return { kind: "exec" as const, argv: segment };
    });
  }

  return [{ kind: "exec", argv }];
}

function parseAction(input: unknown): GuardAction | null {
  if (!input || typeof input !== "object") return null;
  const rec = input as Record<string, unknown>;
  if (rec.action === "write") {
    if (typeof rec.path !== "string" || typeof rec.cwd !== "string") return null;
    return { action: "write", path: rec.path, cwd: rec.cwd };
  }
  if (rec.action === "exec") {
    if (!Array.isArray(rec.argv) || typeof rec.cwd !== "string") return null;
    if (rec.argv.some((x) => typeof x !== "string")) return null;
    return { action: "exec", argv: rec.argv as string[], cwd: rec.cwd };
  }
  return null;
}

export function evaluateHarnessGuard(input: unknown, opts: GuardOptions): GuardDecision {
  const action = parseAction(input);
  if (!action) return { decision: "deny", rule: "invalid-input", reason: "stdin must be one JSON object with action-specific fields" };

  const worktreeAbs = resolve(opts.root, opts.worktreeDir ?? ".worktrees");

  if (action.action === "write") {
    const rel = toRepoRel(opts.root, action.cwd, action.path);
    if (rel === ".factory" || rel.startsWith(".factory/")) {
      if (isFactoryWriteAllowed(rel)) return { decision: "allow" };
      return { decision: "deny", rule: "factory-write", reason: `write denied under .factory/: ${rel}` };
    }
    return { decision: "allow" };
  }

  let effectiveCwd = action.cwd;
  for (const segment of parseExecChain(action.argv)) {
    if (segment.kind === "cd") {
      effectiveCwd = resolve(effectiveCwd, segment.path);
      continue;
    }
    if (isEfkInvocation(segment.argv) && isInsideDir(effectiveCwd, worktreeAbs)) {
      return {
        decision: "deny",
        rule: "worktree-exec",
        reason: `efk invocation denied inside worktree dir (${toRepoRel(opts.root, opts.root, effectiveCwd)})`,
      };
    }
  }

  return { decision: "allow" };
}
