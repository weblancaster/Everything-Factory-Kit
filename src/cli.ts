#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { EfkError } from "./errors";
import { ttyPrompter } from "./prompter";
import type { Ctx } from "./ctx";
import { validateDraft } from "./commands/validate";
import { init } from "./commands/init";
import { planAdd } from "./commands/plan";
import { approve } from "./commands/approve";
import { runLoop } from "./commands/run-loop";
import { canary, doctor } from "./commands/doctor";
import { renderAgents } from "./render";
import { board, next, release, resume, submit, verify } from "./commands/work";

export async function run(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      from: { type: "string" }, role: { type: "string" }, verdict: { type: "string" }, json: { type: "boolean" },
      "expect-version": { type: "string" }, canary: { type: "boolean" }, adapter: { type: "string" }, once: { type: "boolean" },
    },
  });
  const c: Ctx = { ...ctx, expectVersion: values["expect-version"] !== undefined ? Number(values["expect-version"]) : ctx.expectVersion };
  const [verb, a, b] = positionals;
  const need = (v: string | undefined, what: string): string => {
    if (!v) throw new EfkError("USAGE", `missing ${what}`, "Run `efk` with a verb: init validate plan approve next submit verify release board resume run-loop doctor render.");
    return v;
  };
  try {
    const out = (x: unknown) => process.stdout.write(typeof x === "string" ? x : `${JSON.stringify(x)}\n`);
    switch (verb) {
      case "validate": validateDraft(need(a, "draft path")); out({ ok: true }); break;
      case "init": init(c, resolve(need(values.from, "--from <draft>"))); out({ ok: true }); break;
      case "plan":
        if (a !== "add") throw new EfkError("USAGE", "usage: efk plan add <file>", "Use `efk plan add <file>`.");
        out({ plan_id: planAdd(c, resolve(need(b, "plan file"))) });
        break;
      case "approve": await approve(c, need(a, "plan id")); out({ ok: true }); break;
      case "next": out(next(c, need(values.role, "--role <role>"))); break;
      case "submit": submit(c, need(a, "run id")); out({ ok: true }); break;
      case "verify": out(verify(c, need(a, "run id"), resolve(need(values.verdict, "--verdict <file>")))); break;
      case "release": await release(c, need(a, "run id")); out({ ok: true }); break;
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
      case "render": renderAgents(c); out({ ok: true }); break;
      case "board": out(board(c)); break;
      case "resume": out(resume(c)); break;
      default: throw new EfkError("USAGE", `unknown verb ${verb ?? "(none)"}`, "Verbs: init validate plan approve next submit verify release board resume run-loop doctor render.");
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
