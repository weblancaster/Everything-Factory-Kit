#!/usr/bin/env bun
import pkg from "../package.json";
import { auditFactory } from "./audit";
import { apply } from "./commands/apply";
import { approve } from "./commands/approve";
import { autonomyOff } from "./commands/autonomy";
import { cancel } from "./commands/cancel";
import { compileWorkflows } from "./commands/compile-workflows";
import { configText, configView } from "./commands/config";
import { daemon, daemonResume, daemonStatus } from "./commands/daemon";
import { installDaemonService, uninstallDaemonService } from "./commands/daemon-service";
import { canary, doctor, skillsAuditStatus } from "./commands/doctor";
import { execScript } from "./commands/exec";
import { factories } from "./commands/factories";
import { guide } from "./commands/guide";
import { harnessCommand, harnessGuard } from "./commands/harness";
import { history, historyText } from "./commands/history";
import { importWorkflows } from "./commands/import-workflows";
import { init, initExample } from "./commands/init";
import { installSelf } from "./commands/install-self";
import { lessons } from "./commands/lessons";
import { migrate } from "./commands/migrate";
import { formatNotifications, notifications } from "./commands/notifications";
import { runNotify } from "./commands/notify";
import { formatPending, pending } from "./commands/pending";
import { planAdd } from "./commands/plan";
import { planReview } from "./commands/plan-review";
import { COMMANDS } from "./commands/registry";
import { reject } from "./commands/reject";
import { roles } from "./commands/roles";
import { runLoop } from "./commands/run-loop";
import { scorePlan, scoreRecord } from "./commands/score";
import { skills } from "./commands/skills";
import { unblock } from "./commands/unblock";
import { unlockForce } from "./commands/unlock";
import { validate } from "./commands/validate";
import { formatWaitText, waitForFactory } from "./commands/wait";
import { board, next, release, resume, submit, verify } from "./commands/work";
import { workflows } from "./commands/workflows";
import { loadConfig } from "./config";
import { configFile, fpath, type Ctx } from "./ctx";
import { EfkError } from "./errors";
import { readEvents, readEventsAt } from "./events";
import type { Actor } from "./events";
import { findFactoryByRoot } from "./factories";
import { extractRejections, proposal } from "./improve";
import { clusters, readRunFiles, runRows, scorerClusters } from "./introspect";
import { ttyPrompter } from "./prompter";
import { pruneRunsForCtx } from "./prune-runs";
import { renderAgents } from "./render";
import { canonicalJson } from "./replay";
import { isUsableEfkCliPath } from "./shell";
import { stats, type StatsSource } from "./stats";
import { loadEffectiveUserConfig } from "./user-config";
import { buildView } from "./watch/model";
import { watch } from "./watch/server";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

if (process.env.EFK_CLI_PATH && !isUsableEfkCliPath(process.env.EFK_CLI_PATH)) delete process.env.EFK_CLI_PATH;
if (!process.env.EFK_CLI_PATH && isUsableEfkCliPath(import.meta.path)) process.env.EFK_CLI_PATH = import.meta.path;

const HELP = [
  "efk <verb> [args] [flags]",
  ...COMMANDS.map((c) => `  ${c.help ?? [c.verb, c.args].filter(Boolean).join("  ")}`),
  "  score  plan  [--since <ISO>]",
  "  score  record  <scorer_id> <run_id> <score.json>",
  "  -v/--version, -h/--help, --expect-version N, --op-id <id>",
  "Errors: JSON {error_code,message,remediation} on stderr; exit 75 = BOARD_LOCKED. Docs: START-HERE.md",
  "",
].join("\n");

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

const parseIsoMs = (value: string): number => {
  const raw = value.trim();
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw) ? `${raw}Z` : raw;
  return Date.parse(normalized);
};

function loadIntrospectRows(ctx: Ctx, opts: { since?: string; history?: boolean }): { rows: ReturnType<typeof runRows>; allRows: ReturnType<typeof runRows>; events: ReturnType<typeof readEventsAt> } {
  const sinceMs = opts.since === undefined ? null : parseIsoMs(opts.since);
  if (sinceMs !== null && Number.isNaN(sinceMs)) throw new EfkError("USAGE", "invalid --since timestamp", "Pass an ISO-8601 timestamp.");
  const { sources } = loadStatsSources(ctx, opts.history ?? false);
  const events = sources.flatMap((s) => s.events);
  const allRows = runRows(events, readRunFiles(fpath(ctx, "runs")));
  const rows = allRows.filter((r) => sinceMs === null || parseIsoMs(r.claimed_ts) >= sinceMs);
  return { rows, allRows, events };
}

const PROCESS_SESSION = process.env.EFK_SESSION ?? randomUUID();

function parseActor(raw: string): Actor {
  const m = /^(human|agent):(.+)$/.exec(raw.trim());
  if (!m || !m[2]) throw new EfkError("ACTOR_INVALID", "EFK_ACTOR must be `agent:<id>` or `human:<id>`.", "Set EFK_ACTOR to a valid actor identifier.");
  return { kind: m[1] as "human" | "agent", id: m[2], session: PROCESS_SESSION };
}

function deriveActor(base: Ctx, interactive: boolean): Actor {
  if (process.env.EFK_ACTOR) {
    const a = parseActor(process.env.EFK_ACTOR);
    return { ...a, session: process.env.EFK_SESSION ?? a.session };
  }
  if (!base.harness && interactive) return { kind: "human", id: os.userInfo().username, session: process.env.EFK_SESSION ?? PROCESS_SESSION };
  return { kind: "agent", id: base.harness ?? "unknown", session: process.env.EFK_SESSION ?? PROCESS_SESSION };
}

export async function run(argv: string[], ctx: Ctx): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv, allowPositionals: true,
        options: {
          from: { type: "string" }, example: { type: "string" }, role: { type: "string" }, verdict: { type: "string" }, json: { type: "boolean" }, reference: { type: "boolean" }, "draft-template": { type: "boolean" }, "check-template": { type: "boolean" }, "plan-template": { type: "boolean" },
          "expect-version": { type: "string" }, "op-id": { type: "string" }, canary: { type: "boolean" }, adapter: { type: "string" }, once: { type: "boolean" }, history: { type: "boolean" },
          task: { type: "string" }, plan: { type: "string" }, force: { type: "boolean" }, since: { type: "string" }, all: { type: "boolean" },
          harness: { type: "string" }, only: { type: "string" },
          query: { type: "string" }, note: { type: "string" }, wide: { type: "boolean" }, candidate: { type: "string", multiple: true },
          autonomous: { type: "boolean" },
          "no-autonomous": { type: "boolean" },
          "by-chat": { type: "boolean" }, quote: { type: "string" }, confirm: { type: "string" }, reason: { type: "string" }, responses: { type: "string" },
          "allow-unknown-author": { type: "boolean" },
          "dry-run": { type: "boolean" },
          "efk-bin": { type: "string" },
          dir: { type: "string" },
          interval: { type: "string" }, days: { type: "string" },
          test: { type: "boolean" },
          out: { type: "string" }, name: { type: "string" },
          "worktree-dir": { type: "string" },
          port: { type: "string" }, timeout: { type: "string" }, version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" },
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

    const interactive =
      (positionals[0] === "approve" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "apply" && !(values["by-chat"] ?? false) && (Boolean(values.confirm) || ctx.prompter.isInteractive())) ||
      (positionals[0] === "cancel" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "daemon" && positionals[1] === "resume" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "reject" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "roles" && positionals[1] === "approve" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "lessons" && (positionals[1] === "approve" || positionals[1] === "revert") && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "unblock" && !(values["by-chat"] ?? false)) ||
      (positionals[0] === "unlock" && !(values["by-chat"] ?? false));
    const c: Ctx = {
      ...ctx,
      expectVersion: values["expect-version"] !== undefined ? Number(values["expect-version"]) : ctx.expectVersion,
      actor: deriveActor(ctx, interactive),
      opId: values["op-id"] ?? randomUUID(),
    };
    const [verb, a, b] = positionals;
    const need = (v: string | undefined, what: string): string => {
      if (!v) throw new EfkError("USAGE", `missing ${what}`, "Run `efk --help`.");
      return v;
    };

    const out = (x: unknown) => process.stdout.write(typeof x === "string" ? x : `${JSON.stringify(x)}\n`);
    switch (verb) {
      case "apply": {
        const res = await apply(c, resolve(a ?? configFile(c)), {
          byChat: values["by-chat"] ?? false,
          quote: values.quote,
          confirm: values.confirm,
        });
        out(res);
        break;
      }
      case "approve": {
        if (values.autonomous && values["no-autonomous"]) throw new EfkError("USAGE", "cannot use --autonomous and --no-autonomous together", "Choose one mode.");
        const userCfg = loadEffectiveUserConfig();
        const autonomous = values["no-autonomous"] ? false : (values.autonomous ?? (userCfg.autonomyDefault === "on"));
        const autonomousSource = values["no-autonomous"] || values.autonomous ? "flag" : "default";
        out(await approve(c, need(a, "plan id"), { byChat: values["by-chat"] ?? false, quote: values.quote, confirm: values.confirm, autonomous, autonomousSource }));
        break;
      }
      case "audit": {
        const findings = auditFactory(c);
        out({ ok: findings.length === 0, findings });
        break;
      }
      case "autonomy": {
        if (a !== "off") throw new EfkError("USAGE", "usage: efk autonomy off <plan> [--reason <text>]", "Run `efk --help`.");
        out(autonomyOff(c, need(b, "plan id"), { reason: values.reason }));
        break;
      }
      case "board": out(board(c)); break;
      case "cancel": out(await cancel(c, need(a, "task id"), { reason: values.reason, byChat: values["by-chat"] ?? false, quote: values.quote })); break;
      case "compile-workflows":
        out(compileWorkflows(resolve(need(a, "workflows.md path")), {
          out: values.out,
          name: values.name,
        }));
        break;
      case "config": {
        const view = configView(c);
        out(values.json ? view : configText(view));
        break;
      }
      case "daemon": {
        if (a === "install") {
          out(installDaemonService(c, { dryRun: values["dry-run"], efkBin: values["efk-bin"] }));
          break;
        }
        if (a === "uninstall") {
          out(uninstallDaemonService(c, { dryRun: values["dry-run"] }));
          break;
        }
        if (a === "resume") {
          out(await daemonResume(c, need(b, "resume target"), {
            byChat: values["by-chat"] ?? false,
            quote: values.quote,
            confirm: values.confirm,
          }));
          break;
        }
        if (a === "status") {
          out(daemonStatus(c));
          break;
        }
        if (a !== undefined) throw new EfkError("USAGE", "usage: efk daemon [--once] [--interval <sec>] | efk daemon status | efk daemon resume <role|all|budget> [--by-chat --quote <text> --confirm <token>] | efk daemon install [--dry-run] [--efk-bin <path>] | efk daemon uninstall [--dry-run]", "Run `efk --help`.");
        const rawActor = process.env.EFK_ACTOR;
        if (rawActor) {
          const parsed = parseActor(rawActor);
          if (parsed.kind === "human") throw new EfkError("USAGE", "daemon runs as an agent", "Set EFK_ACTOR to an agent identifier or leave unset.");
        }
        const daemonCtx: Ctx = {
          ...c,
          actor: rawActor ? parseActor(rawActor) : { kind: "agent", id: "daemon", session: PROCESS_SESSION },
        };
        const intervalNum = values.interval !== undefined ? Number.parseInt(values.interval, 10) : undefined;
        if (values.interval !== undefined && (!Number.isInteger(intervalNum) || intervalNum! < 5)) {
          throw new EfkError("USAGE", "invalid --interval", "Pass an integer number of seconds (minimum 5).");
        }
        await daemon(daemonCtx, { once: values.once, interval: intervalNum });
        out({ ok: true });
        break;
      }
      case "doctor": {
        const findings = doctor(c);
        const skills_audit = skillsAuditStatus(c);
        if (values.json) {
          const canaryOut = values.canary ? { canary: "pass", ...(await canary(c, values.adapter)) } : {};
          out({ skills_audit, findings, ...canaryOut });
        } else {
          out(findings.map((f) => `${f.level} ${f.code} ${f.message}\n`).join(""));
        }
        if (findings.some((f) => f.level === "ERROR")) return 1;
        if (values.canary && !values.json) out({ canary: "pass", ...(await canary(c, values.adapter)) });
        break;
      }
      case "exec": return await execScript(need(a, "script file"), positionals.slice(2));
      case "factories": {
        out(factories(c, positionals.slice(1), { json: values.json }));
        break;
      }
      case "guide": {
        const guideModes = Number(values.reference ?? false) + Number(values["draft-template"] ?? false) + Number(values["check-template"] ?? false) + Number(values["plan-template"] ?? false);
        if (guideModes > 1) throw new EfkError("USAGE", "use only one of --reference, --draft-template, --check-template, --plan-template", "Run `efk --help`.");
        if (values.harness && guideModes > 0) throw new EfkError("USAGE", "--harness cannot be combined with --reference, --draft-template, --check-template, or --plan-template", "Run `efk --help`.");
        if (values.name && !values.harness) throw new EfkError("USAGE", "--name requires --harness", "Run `efk --help`.");
        out(guide({ reference: values.reference, draftTemplate: values["draft-template"], checkTemplate: values["check-template"], planTemplate: values["plan-template"], harness: values.harness, name: values.name }));
        break;
      }
      case "harness": {
        if (a === "guard") {
          const res = await harnessGuard(c, positionals.slice(1), { worktreeDir: values["worktree-dir"] });
          if (res.stdout) out(res.stdout);
          return res.code;
        }
        out(harnessCommand(c, positionals.slice(1), { harness: values.harness, only: values.only, dryRun: values["dry-run"] }));
        break;
      }
      case "history": {
        const rows = history(c, { taskId: values.task, planId: values.plan });
        if (values.json) out(rows);
        else out(historyText(rows));
        break;
      }
      case "import-workflows": out(importWorkflows(c, resolve(need(a, "workflows.md path")))); break;
      case "improve": {
        const cfg = loadConfig(c);
        const role = cfg.roles.find((r) => r.stage === "PRODUCE");
        if (!role) throw new EfkError("USAGE", "no PRODUCE role in this factory", "Add one to efk.yaml.");
        const { rows, allRows, events } = loadIntrospectRows(c, { since: values.since, history: values.history });
        const combined = [...clusters(rows, { includeStale: values.all, allRows }), ...scorerClusters(events)]
          .sort((x, y) => y.count - x.count || x.key.localeCompare(y.key));
        const sinceMs = values.since === undefined ? null : parseIsoMs(values.since);
        const rejections = extractRejections(events, sinceMs);
        const p = proposal(c.now().toISOString(), role.id, combined, auditFactory(c), rejections);
        if (!p) {
          out({ ok: true, proposal: null });
          break;
        }
        const path = fpath(c, "proposals", `${p.id}.plan.yaml`);
        if (existsSync(path)) throw new EfkError("PROPOSAL_EXISTS", `${relative(c.root, path)} already exists`, "Wait a minute or delete the old proposal.");
        mkdirSync(fpath(c, "proposals"), { recursive: true });
        writeFileSync(path, p.yaml);
        const rel = relative(c.root, path);
        out({ ok: true, proposal: rel, next: `review and edit it, then: efk plan add ${rel} && efk approve ${p.id}` });
        break;
      }
      case "init": {
        if (values.from && values.example) throw new EfkError("USAGE", "use either --from or --example", "Run `efk --help`.");
        if (values.example) {
          initExample(c, values.example);
        } else if (values.from) {
          init(c, resolve(values.from));
        } else if (existsSync(configFile(c))) {
          init(c, configFile(c));
        } else {
          throw new EfkError("USAGE", "missing init source", "Run `efk init --from <draft>` or create `.factory/config/factory.yaml`, then run `efk init`." );
        }
        out({ ok: true });
        break;
      }
      case "install-self": {
        out(installSelf({ dir: values.dir }));
        break;
      }
      case "introspect": {
        const { rows, allRows, events } = loadIntrospectRows(c, { since: values.since, history: values.history });
        const combined = [...clusters(rows, { includeStale: values.all, allRows }), ...scorerClusters(events)]
          .sort((x, y) => y.count - x.count || x.key.localeCompare(y.key));
        out(canonicalJson({ runs: rows.length, clusters: combined, rows }));
        break;
      }
      case "lessons": out(await lessons(c, positionals.slice(1), {
        byChat: values["by-chat"],
        quote: values.quote,
        confirm: values.confirm,
        reason: values.reason,
        since: values.since,
        role: values.role,
        history: values.history,
      })); break;
      case "migrate": out(migrate(c)); break;
      case "next": out(next(c, need(values.role, "--role <role>"))); break;
      case "notifications": {
        const r = notifications(c);
        out(values.json ? r : formatNotifications(r));
        break;
      }
      case "notify": {
        const res = await runNotify(c, { test: values.test });
        out(values.json ? res : (res.test ? "EFK notifications work\n" : `Notified ${res.sent} item(s)\n`));
        break;
      }
      case "pending": {
        const r = pending(c);
        out(values.json ? r : formatPending(r));
        break;
      }
      case "plan":
        if (a === "add") {
          out({ plan_id: planAdd(c, resolve(need(b, "plan file")), { responsesFile: values.responses ? resolve(values.responses) : undefined }) });
          break;
        }
        if (a === "review") {
          out(await planReview(c, need(b, "plan id"), { allowUnknownAuthor: values["allow-unknown-author"] }));
          break;
        }
        throw new EfkError("USAGE", "usage: efk plan add <file> [--responses <file>] | efk plan review <plan_id>", "Run `efk --help`.");
      case "reject": {
        out(await reject(c, need(a, "plan_id or run_id"), {
          reason: values.reason,
          byChat: values["by-chat"] ?? false,
          quote: values.quote,
          confirm: values.confirm,
        }));
        break;
      }
      case "release": await release(c, need(a, "run id"), { byChat: values["by-chat"] ?? false, quote: values.quote, confirm: values.confirm }); out({ ok: true }); break;
      case "render": renderAgents(c); out({ ok: true }); break;
      case "resume": out(resume(c)); break;
      case "roles": out(await roles(c, positionals.slice(1), { byChat: values["by-chat"], quote: values.quote, confirm: values.confirm })); break;
      case "run-loop": {
        const runs = await runLoop(c, need(values.role, "--role <role>"), { once: values.once });
        out({ runs });
        break;
      }
      case "runs": {
        if (a !== "prune") throw new EfkError("USAGE", "usage: efk runs prune [--days <n>] [--dry-run]", "Run `efk --help`.");
        const days = values.days === undefined ? undefined : Number(values.days);
        if (days !== undefined && (!Number.isInteger(days) || days < 0)) throw new EfkError("USAGE", "--days must be an integer >= 0", "Pass --days 6.");
        out({ removed: pruneRunsForCtx(c, { days, dryRun: values["dry-run"] }) });
        break;
      }
      case "score": {
        if (a === "plan") {
          out(canonicalJson(scorePlan(c, { since: values.since })));
          break;
        }
        if (a === "record") {
          out(scoreRecord(c, need(b, "scorer id"), need(positionals[3], "run id"), resolve(need(positionals[4], "score.json path"))));
          break;
        }
        throw new EfkError("USAGE", "usage: efk score plan [--since ISO] | efk score record <scorer_id> <run_id> <score.json>", "Run `efk --help`.");
      }
      case "skills": out(await skills(c, positionals.slice(1), {
        role: values.role,
        query: values.query,
        note: values.note,
        json: values.json,
        byChat: values["by-chat"],
        wide: values.wide,
        candidate: values.candidate,
      })); break;
      case "stats": {
        const { sources, missing } = loadStatsSources(c, values.history ?? false);
        out(canonicalJson(stats(sources, missing)));
        break;
      }
      case "submit": submit(c, need(a, "run id")); out({ ok: true }); break;
      case "unblock": {
        out(await unblock(c, need(a, "task id"), { byChat: values["by-chat"] ?? false, quote: values.quote, confirm: values.confirm }));
        break;
      }
      case "unlock": {
        if (!values.force) throw new EfkError("USAGE", "usage: efk unlock --force", "Pass `--force` to unlock.");
        out(await unlockForce(c, { byChat: values["by-chat"] ?? false, quote: values.quote }));
        break;
      }
      case "validate": validate(c, a); out({ ok: true }); break;
      case "verify": out(verify(c, need(a, "run id"), resolve(need(values.verdict, "--verdict <file>")))); break;
      case "wait": {
        if (a !== undefined) throw new EfkError("USAGE", "usage: efk wait [--since <seq>] [--timeout <sec>] [--only human] [--json]", "Run `efk --help`.");
        if (values.only !== undefined && values.only !== "human") throw new EfkError("USAGE", "invalid --only", "Use `--only human`." );
        const since = values.since !== undefined ? Number(values.since) : undefined;
        if (values.since !== undefined && (!Number.isInteger(since) || !/^\d+$/.test(values.since))) throw new EfkError("USAGE", "invalid --since", "Pass a non-negative integer seq.");
        const timeoutSec = values.timeout !== undefined ? Number(values.timeout) : undefined;
        if (values.timeout !== undefined && (!Number.isInteger(timeoutSec) || !/^\d+$/.test(values.timeout))) throw new EfkError("USAGE", "invalid --timeout", "Pass an integer in range 1..86400.");
        const res = await waitForFactory(c, loadConfig(c), { since, timeoutSec, onlyHuman: values.only === "human" });
        out(values.json ? res : formatWaitText(res));
        break;
      }
      case "watch": {
        if (values.once) {
          out(buildView(loadConfig(c), readEvents(c)));
          break;
        }
        const overridePort = values.port !== undefined ? Number(values.port) : null;
        const registered = overridePort === null ? findFactoryByRoot(c.root) : null;
        const port = overridePort ?? registered?.watch_port ?? 4747;
        await watch(c, port, { factoryId: registered?.id });
        break;
      }
      case "workflows": out(await workflows(c, positionals.slice(1), {
        byChat: values["by-chat"],
        quote: values.quote,
        confirm: values.confirm,
        json: values.json,
      })); break;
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
  const harness = process.env.EFK_HARNESS ?? null;
  const baseCtx: Ctx = {
    root: process.cwd(), now: () => new Date(), prompter: ttyPrompter, expectVersion: null,
    harness, model: process.env.EFK_MODEL ?? null,
    actor: { kind: "agent", id: harness ?? "unknown", session: PROCESS_SESSION },
    opId: randomUUID(),
  };
  const ctx: Ctx = { ...baseCtx, actor: deriveActor(baseCtx, false) };
  process.exit(await run(process.argv.slice(2), ctx));
}
