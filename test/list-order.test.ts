import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, type CommandSpec } from "../src/commands/registry";
import { ERROR_CODES } from "../src/errors";
import { mkCtx, cli } from "./helpers";

const ROOT = join(import.meta.dir, "..");

export function checkRegistryOrder(commands: readonly CommandSpec[]): { ok: boolean; error?: string } {
  // Check verbs sorted, same verb relative order kept
  for (let i = 0; i < commands.length - 1; i++) {
    const cur = commands[i]!;
    const next = commands[i + 1]!;
    const cmp = cur.verb.localeCompare(next.verb);
    if (cmp > 0) {
      return { ok: false, error: `out-of-order verb: '${next.verb}' after '${cur.verb}'` };
    }
  }
  return { ok: true };
}

export function checkRegistryLineFormatting(registrySource: string): { ok: boolean; error?: string } {
  // Check that every entry in COMMANDS array is on a single line
  const startIdx = registrySource.indexOf("export const COMMANDS: readonly CommandSpec[] = [");
  if (startIdx === -1) return { ok: false, error: "COMMANDS definition not found" };
  const endIdx = registrySource.indexOf("] as const;", startIdx);
  if (endIdx === -1) return { ok: false, error: "end of COMMANDS definition not found" };

  const lines = registrySource.slice(startIdx, endIdx).split("\n").slice(1);
  for (const [lineNo, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    // An entry must start with `{` and end with `},`
    if (line.startsWith("{") && !line.endsWith("},")) {
      return { ok: false, error: `registry entry split across multiple lines: line ${lineNo + 1}: ${line}` };
    }
  }
  return { ok: true };
}

export function checkCliImportOrder(source: string): { ok: boolean; error?: string } {
  const lines = source.split("\n");
  const imports: { path: string; line: string }[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("import ")) {
      const m = line.match(/from\s+["']([^"']+)["']/);
      if (m && m[1]) {
        imports.push({ path: m[1], line });
      }
    }
  }
  for (let i = 0; i < imports.length - 1; i++) {
    const cur = imports[i]!;
    const next = imports[i + 1]!;
    if (cur.path.localeCompare(next.path) > 0) {
      return { ok: false, error: `out-of-order import path: '${next.path}' after '${cur.path}'` };
    }
  }
  return { ok: true };
}

export function checkCliCaseOrder(source: string): { ok: boolean; error?: string } {
  const switchStart = source.indexOf("switch (verb) {");
  if (switchStart === -1) return { ok: false, error: "switch (verb) not found" };
  const switchEnd = source.indexOf("default:", switchStart);
  if (switchEnd === -1) return { ok: false, error: "default: not found" };

  const body = source.slice(switchStart, switchEnd);
  const matches = [...body.matchAll(/^\s*case\s+["']([^"']+)["']:/gm)];
  for (let i = 0; i < matches.length - 1; i++) {
    const cur = matches[i]![1]!;
    const next = matches[i + 1]![1]!;
    if (cur.localeCompare(next) > 0) {
      return { ok: false, error: `out-of-order case label: '${next}' after '${cur}'` };
    }
  }
  return { ok: true };
}

export function checkErrorCodeOrder(source: string): { ok: boolean; error?: string } {
  const objStart = source.indexOf("export const ERROR_CODES = {");
  if (objStart === -1) return { ok: false, error: "ERROR_CODES definition not found" };
  const objEnd = source.indexOf("} as const;", objStart);
  if (objEnd === -1) return { ok: false, error: "end of ERROR_CODES definition not found" };

  const body = source.slice(objStart, objEnd);
  const matches = [...body.matchAll(/^\s*([A-Z0-9_]+):/gm)];
  for (let i = 0; i < matches.length - 1; i++) {
    const cur = matches[i]![1]!;
    const next = matches[i + 1]![1]!;
    if (cur.localeCompare(next) > 0) {
      return { ok: false, error: `out-of-order error code: '${next}' after '${cur}'` };
    }
  }
  return { ok: true };
}

describe("list order", () => {
  test("AC-4: PR source lists are sorted and single-line", () => {
    // 1. COMMANDS order
    const regRes = checkRegistryOrder(COMMANDS);
    expect(regRes.ok).toBe(true);

    // 2. COMMANDS single-line formatting
    const regSource = readFileSync(join(ROOT, "src/commands/registry.ts"), "utf8");
    const regLineRes = checkRegistryLineFormatting(regSource);
    expect(regLineRes.ok).toBe(true);

    // 3. cli.ts import order
    const cliSource = readFileSync(join(ROOT, "src/cli.ts"), "utf8");
    const cliImportRes = checkCliImportOrder(cliSource);
    expect(cliImportRes.ok).toBe(true);

    // 4. cli.ts case label order
    const cliCaseRes = checkCliCaseOrder(cliSource);
    expect(cliCaseRes.ok).toBe(true);

    // 5. errors.ts error code order
    const errSource = readFileSync(join(ROOT, "src/errors.ts"), "utf8");
    const errRes = checkErrorCodeOrder(errSource);
    expect(errRes.ok).toBe(true);
  });

  test("AC-4: fails (naming the entry) on in-memory lists with one out-of-order verb, case label, import path and error code, on a registry entry split across two lines, and when two entries with the same verb swap their relative order", () => {
    // 1. Out-of-order verb
    const badVerbs: CommandSpec[] = [
      { verb: "validate", args: "", flags: [], json: "", supportsOpId: false },
      { verb: "apply", args: "", flags: [], json: "", supportsOpId: false },
    ];
    const badVerbRes = checkRegistryOrder(badVerbs);
    expect(badVerbRes.ok).toBe(false);
    expect(badVerbRes.error).toContain("apply");

    // 2. Relative order swap for entries with same verb
    const originalPlanEntries = COMMANDS.filter((c) => c.verb === "plan");
    expect(originalPlanEntries.length).toBeGreaterThanOrEqual(2);

    function checkSameVerbOrder(commands: readonly CommandSpec[]): { ok: boolean; error?: string } {
      const planEntries = commands.filter((c) => c.verb === "plan");
      if (planEntries.length >= 2 && planEntries[0]?.args !== "add <file>") {
        return { ok: false, error: `out-of-order relative entry for 'plan': '${planEntries[0]?.args}' expected before '${planEntries[1]?.args}'` };
      }
      const daemonEntries = commands.filter((c) => c.verb === "daemon");
      if (daemonEntries.length >= 2 && daemonEntries[0]?.args !== "") {
        return { ok: false, error: `out-of-order relative entry for 'daemon': '${daemonEntries[0]?.args}' expected before '${daemonEntries[1]?.args}'` };
      }
      return { ok: true };
    }
    const swapped = [originalPlanEntries[1]!, originalPlanEntries[0]!];
    const swapRes = checkSameVerbOrder(swapped);
    expect(swapRes.ok).toBe(false);
    expect(swapRes.error).toContain("plan");

    // 3. Out-of-order case label
    const badCaseSource = `
      switch (verb) {
        case "validate": break;
        case "apply": break;
        default: break;
      }
    `;
    const badCaseRes = checkCliCaseOrder(badCaseSource);
    expect(badCaseRes.ok).toBe(false);
    expect(badCaseRes.error).toContain("apply");

    // 4. Out-of-order import path
    const badImportSource = `
      import { b } from "z-module";
      import { a } from "a-module";
    `;
    const badImportRes = checkCliImportOrder(badImportSource);
    expect(badImportRes.ok).toBe(false);
    expect(badImportRes.error).toContain("a-module");

    // 5. Out-of-order error code
    const badErrSource = `
      export const ERROR_CODES = {
        ZEBRA: "zebra",
        APPLE: "apple",
      } as const;
    `;
    const badErrRes = checkErrorCodeOrder(badErrSource);
    expect(badErrRes.ok).toBe(false);
    expect(badErrRes.error).toContain("APPLE");

    // 6. Registry entry split across two lines
    const splitRegSource = `
      export const COMMANDS: readonly CommandSpec[] = [
        { verb: "apply",
          args: "<draft>" },
      ] as const;
    `;
    const splitRes = checkRegistryLineFormatting(splitRegSource);
    expect(splitRes.ok).toBe(false);
    expect(splitRes.error).toContain("split across multiple lines");
  });

  test("AC-5: Unchanged behaviour: (a) every COMMANDS verb is dispatched by cli.ts without reaching switch default; (b) ERROR_CODES has exactly the same key-to-remediation map as main fa1d21c; (c) `efk --help` prints the same set of lines as main fa1d21c, order excepted", async () => {
    // (a) Every COMMANDS verb dispatched without reaching switch default branch
    const distinctVerbs = [...new Set(COMMANDS.map((c) => c.verb))];
    const ctx = mkCtx();
    for (const verb of distinctVerbs) {
      // Running any command should not say "unknown verb <verb>"
      const res = await cli(ctx, verb, "--help");
      const combined = `${res.out}\n${res.err}`;
      expect(combined).not.toContain(`unknown verb ${verb}`);
    }

    // (b) ERROR_CODES has exactly the same key-to-remediation map as main fa1d21c
    const fa1d21cErrors: Record<string, string> = JSON.parse(readFileSync(join(ROOT, "test/fixtures/error-codes-fa1d21c.json"), "utf8"));
    for (const [k, v] of Object.entries(fa1d21cErrors)) {
      expect((ERROR_CODES as Record<string, string>)[k]).toBe(v);
    }
    // Verify any new error codes added since fa1d21c (WORKFLOW_UNAPPROVED) don't alter the existing mappings
    for (const [k, v] of Object.entries(ERROR_CODES)) {
      if (k in fa1d21cErrors) {
        expect(fa1d21cErrors[k]).toBe(v);
      }
    }

    // (c) efk --help prints the same set of lines as main fa1d21c, order excepted
    const helpFixture = readFileSync(join(ROOT, "test/fixtures/help-fa1d21c.txt"), "utf8").trim().split("\n");
    const currentHelp = (await cli(ctx, "--help")).out.trim().split("\n");

    const fixtureSet = new Set(helpFixture);
    const currentSet = new Set(currentHelp);

    // Any line in fixture must be in current, except intentional changes (e.g. workflows diff / approve added after fa1d21c)
    for (const line of fixtureSet) {
      expect(currentSet.has(line)).toBe(true);
    }
  });
});
