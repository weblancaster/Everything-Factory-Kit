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

export function checkErrorCodesContainBase(
  current: Record<string, string>,
  base: Record<string, string>,
): { ok: boolean; error?: string } {
  for (const [key, remediation] of Object.entries(base)) {
    if (!(key in current)) {
      return { ok: false, error: `missing error code: '${key}'` };
    }
    if (current[key] !== remediation) {
      return {
        ok: false,
        error: `remediation text changed for error code '${key}': expected '${remediation}', got '${current[key]}'`,
      };
    }
  }
  return { ok: true };
}

export function checkHelpLinesContainBase(
  currentHelpLines: readonly string[],
  baseHelpLines: readonly string[],
): { ok: boolean; error?: string } {
  const currentSet = new Set(currentHelpLines);
  for (const line of baseHelpLines) {
    if (!currentSet.has(line)) {
      return { ok: false, error: `missing help line: '${line}'` };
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

  test("AC-5: Unchanged behaviour: (a) every COMMANDS verb has a case label in the main dispatch switch of src/cli.ts and an unknown verb reaches default (USAGE); (b) ERROR_CODES has no removed or changed entries compared to main 62b4a5f; (c) `efk --help` contains all lines from main 62b4a5f, order excepted, no removed or changed entries", async () => {
    // (a) every COMMANDS verb has a `case` label in the main dispatch switch of src/cli.ts (checked by parsing the file, not by running commands)
    const cliSource = readFileSync(join(ROOT, "src/cli.ts"), "utf8");
    const switchStart = cliSource.indexOf("switch (verb) {");
    expect(switchStart).toBeGreaterThan(-1);
    const switchEnd = cliSource.indexOf("default:", switchStart);
    expect(switchEnd).toBeGreaterThan(-1);
    const switchBody = cliSource.slice(switchStart, switchEnd);
    const caseLabels = new Set([...switchBody.matchAll(/^\s*case\s+["']([^"']+)["']:/gm)].map((m) => m[1]));

    const distinctVerbs = [...new Set(COMMANDS.map((c) => c.verb))];
    for (const verb of distinctVerbs) {
      expect(caseLabels.has(verb)).toBe(true);
    }

    // and an unknown verb reaches the default branch (USAGE)
    const ctx = mkCtx();
    const res = await cli(ctx, "nonexistent-verb-xyz-123");
    expect(res.code).toBe(1);
    const err = JSON.parse(res.err) as { error_code: string; message: string };
    expect(err.error_code).toBe("USAGE");
    expect(err.message).toContain("unknown verb nonexistent-verb-xyz-123");

    // (b) ERROR_CODES has no removed or changed entries compared to main 62b4a5f (extra keys allowed)
    const baseErrors = JSON.parse(readFileSync(join(ROOT, "test/fixtures/error-codes-62b4a5f.json"), "utf8")) as Record<string, string>;
    const errCodesRes = checkErrorCodesContainBase(ERROR_CODES as Record<string, string>, baseErrors);
    expect(errCodesRes.ok).toBe(true);

    // (c) efk --help contains all lines from main 62b4a5f, order excepted (extra lines allowed)
    const helpFixture = readFileSync(join(ROOT, "test/fixtures/help-62b4a5f.txt"), "utf8").trim().split("\n");
    const currentHelp = (await cli(ctx, "--help")).out.trim().split("\n");

    const helpRes = checkHelpLinesContainBase(currentHelp, helpFixture);
    expect(helpRes.ok).toBe(true);
  });

  test("AC-1: The error-code check passes with an extra key added to an in-memory copy of ERROR_CODES and fails, naming the key, when a fixture key is removed or its remediation text changed", () => {
    const baseErrors = JSON.parse(readFileSync(join(ROOT, "test/fixtures/error-codes-62b4a5f.json"), "utf8")) as Record<string, string>;

    // 1. Passes with an extra key added
    const withExtra: Record<string, string> = {
      ...baseErrors,
      BRAND_NEW_CODE_XYZ: "New error code remediation",
    };
    const passRes = checkErrorCodesContainBase(withExtra, baseErrors);
    expect(passRes.ok).toBe(true);

    // 2. Fails naming the key when a fixture key is removed
    const withRemoved: Record<string, string> = { ...baseErrors };
    delete withRemoved.USAGE;
    const removedRes = checkErrorCodesContainBase(withRemoved, baseErrors);
    expect(removedRes.ok).toBe(false);
    expect(removedRes.error).toContain("USAGE");

    // 3. Fails naming the key when a fixture key's remediation text is changed
    const withChanged: Record<string, string> = {
      ...baseErrors,
      USAGE: "Different usage remediation text",
    };
    const changedRes = checkErrorCodesContainBase(withChanged, baseErrors);
    expect(changedRes.ok).toBe(false);
    expect(changedRes.error).toContain("USAGE");
  });

  test("AC-2: The help check passes with an extra help line and fails, naming the line, when a fixture line is missing", () => {
    const helpFixture = readFileSync(join(ROOT, "test/fixtures/help-62b4a5f.txt"), "utf8").trim().split("\n");

    // 1. Passes with an extra line added
    const withExtra = [...helpFixture, "  efk extra-cmd <arg>  # brand new command help line"];
    const passRes = checkHelpLinesContainBase(withExtra, helpFixture);
    expect(passRes.ok).toBe(true);

    // 2. Fails naming the missing line when a fixture line is removed
    const removedLine = helpFixture[0]!;
    const withRemoved = helpFixture.slice(1);
    const removedRes = checkHelpLinesContainBase(withRemoved, helpFixture);
    expect(removedRes.ok).toBe(false);
    expect(removedRes.error).toContain(removedLine);
  });
});
