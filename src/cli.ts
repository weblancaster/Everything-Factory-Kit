#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { EfkError } from "./errors";
import { ttyPrompter } from "./prompter";
import type { Ctx } from "./ctx";
import { validateDraft } from "./commands/validate";
import { init, initExample } from "./commands/init";
import { planAdd } from "./commands/plan";
import { approve } from "./commands/approve";
import { runLoop } from "./commands/run-loop";
import { canary, doctor } from "./commands/doctor";
import { renderAgents } from "./render";
import { execScript } from "./commands/exec";
import { board, next, release, resume, submit, verify } from "./commands/work";
import { canonicalJson } from "./replay";
import { readEvents, readEventsAt } from "./events";
import { stats, type StatsSource } from "./stats";
import { loadConfig } from "./config";
import { buildView } from "./watch/model";
import { watch } from "./watch/server";
import pkg from "../package.json";
import { guide } from "./commands/guide";

if (!process.env.EFK_CLI_PATH) process.env.EFK_CLI_PATH = import.meta.path;

const HELP = `efk <verb> [args] [flags]
  guide
  init  (--from <draft> | --example <name>)
  validate  <draft>
  plan  add <file>
  approve  <plan> [--by-chat --quote "..."]
  next  --role <role>
  submit  <run>
  verify  <run> --verdict <file>
  release  <run> [--by-chat --quote "..."]
  board
  resume
  stats  [--history]
  watch  [--port 4747] [--once]
  run-loop  --role <role> [--once]
  doctor  [--canary] [--adapter <name>]
  exec  <file> [args...]
  render
  -v/--version, -h/--help, --expect-version N
Errors: JSON {error_code,message,remediation} on stderr; exit 75 = BOARD_LOCKED. Docs: docs/getting-started.md
`;

function loadStatsSources(ctx: Ctx, history: boolean): { sources: StatsSource[]; missing: string[] } {
  const sourceEvents = (path: string, fullPath: string, sources: StatsSource[], missing: string[]) => {
    if (!existsSync(fullPath)) {
      missing.push(path);
      return;
    }
    const events = readEventsAt(fullPath);
    sources.push({ path, events });
  };

  const sources: StatsSource[] = [];
  const missing: string[] = [];
  const currentPath = ".factory/events.jsonl";

  if (history) {
    const indexPath = join(ctx.root, "factory/history/index.txt");
    if (existsSync(indexPath)) {
      const lines = readFileSync(indexPath, "utf8").split("\n");
      for (const [i, raw] of lines.entries()) {
        const line = raw.trim();
        if (line === "") continue;
        const fields = line.split(/\s+/);
        if (fields.length < 2)
          throw new EfkError("HISTORY_INDEX_INVALID", `factory/history/index.txt line ${i + 1}: expected at least 2 fields`, "Fix the index format: `<ts> <dir> events=N`.");
        const dir = fields[1]!;
        if (isAbsolute(dir))
          throw new EfkError("HISTORY_INDEX_INVALID", `factory/history/index.txt line ${i + 1}: absolute path is not allowed`, "Use a repo-relative backup directory.");
        const resolvedDir = resolve(ctx.root, dir);
        const rel = relative(ctx.root, resolvedDir);
        if (rel.startsWith("..") || isAbsolute(rel))
          throw new EfkError("HISTORY_INDEX_INVALID", `factory/history/index.txt line ${i + 1}: path escapes the repo root`, "Use a directory within this repository.");
        const p = join(dir, "events.jsonl");
        sourceEvents(p, join(resolvedDir, "events.jsonl"), sources, missing);
      }
    }
  }

  sourceEvents(currentPath, join(ctx.root, currentPath), sources, missing);
  return { sources, missing };
}

export async function run(argv: string[], ctx: Ctx): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv, allowPositionals: true,
        options: {
          from: { type: "string" }, example: { type: "string" }, role: { type: "string" }, verdict: { type: "string" }, json: { type: "boolean" },
          "expect-version": { type: "string" }, canary: { type: "boolean" }, adapter: { type: "string" }, once: { type: "boolean" }, history: { type: "boolean" },
          "by-chat": { type: "boolean" }, quote: { type: "string" },
          port: { type: "string" }, version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
        },
      });
    } catch (e) {
      throw new EfkError("USAGE", (e as Error).message, "Run `efk --help`.");
    }

    const { values, positionals } = parsed;
    if (values.version) {
      process.stdout.write(`efk ${pkg.version}\n`);
      return 0;
    }
    if (values.help) {
      process.stdout.write(HELP);
      return 0;
    }

    const c: Ctx = { ...ctx, expectVersion: values["expect-version"] !== undefined ? Number(values["expect-version"]) : ctx.expectVersion };
    const [verb, a, b] = positionals;
    const need = (v: string | undefined, what: string): string => {
      if (!v) throw new EfkError("USAGE", `missing ${what}`, "Run `efk --help`.");
      return v;
    };

    const out = (x: unknown) => process.stdout.write(typeof x === "string" ? x : `${JSON.stringify(x)}\n`);
    switch (verb) {
      case "guide": out(guide()); break;
      case "validate": validateDraft(need(a, "draft path")); out({ ok: true }); break;
      case "init": {
        if (values.from && values.example) throw new EfkError("USAGE", "use either --from or --example", "Run `efk --help`.");
        if (values.example) initExample(c, values.example);
        else init(c, resolve(need(values.from, "--from <draft>")));
        out({ ok: true });
        break;
      }
      case "plan":
        if (a !== "add") throw new EfkError("USAGE", "usage: efk plan add <file>", "Use `efk plan add <file>`." );
        out({ plan_id: planAdd(c, resolve(need(b, "plan file"))) });
        break;
      case "approve": await approve(c, need(a, "plan id"), { byChat: values["by-chat"] ?? false, quote: values.quote }); out({ ok: true }); break;
      case "next": out(next(c, need(values.role, "--role <role>"))); break;
      case "submit": submit(c, need(a, "run id")); out({ ok: true }); break;
      case "verify": out(verify(c, need(a, "run id"), resolve(need(values.verdict, "--verdict <file>")))); break;
      case "release": await release(c, need(a, "run id"), { byChat: values["by-chat"] ?? false, quote: values.quote }); out({ ok: true }); break;
      case "run-loop": {
        const runs = await runLoop(c, need(values.role, "--role <role>"), { once: values.once });
        out({ runs });
        break;
      }
      case "doctor": {
        const findings = doctor(c);
        out(findings.map((f) => `${f.level} ${f.code} ${f.message}\n`).join(""));
        if (findings.some((f) => f.level === "ERROR")) return 1;
        if (values.canary) out({ canary: "pass", ...(await canary(c, values.adapter)) });
        break;
      }
      case "exec": return await execScript(need(a, "script file"), positionals.slice(2));
      case "render": renderAgents(c); out({ ok: true }); break;
      case "board": out(board(c)); break;
      case "resume": out(resume(c)); break;
      case "stats": {
        const { sources, missing } = loadStatsSources(c, values.history ?? false);
        out(canonicalJson(stats(sources, missing)));
        break;
      }
      case "watch": {
        if (values.once) {
          out(buildView(loadConfig(c), readEvents(c)));
          break;
        }
        await watch(c, Number(values.port ?? 4747));
        break;
      }
      default: throw new EfkError("USAGE", `unknown verb ${verb ?? "(none)"}`, "Run `efk --help`.");
    }
    return 0;
  } catch (e) {
    if (e instanceof EfkError) {
      process.stderr.write(`${JSON.stringify(e.toJSON())}\n`);
      return e.exitCode;
    }
    throw e;
  }
}

if (import.meta.main) {
  const ctx: Ctx = {
    root: process.cwd(), now: () => new Date(), prompter: ttyPrompter, expectVersion: null,
    harness: process.env.EFK_HARNESS ?? null, model: process.env.EFK_MODEL ?? null,
  };
  process.exit(await run(process.argv.slice(2), ctx));
}
