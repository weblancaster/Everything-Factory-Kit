import { execSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync, watch as fsWatch } from "node:fs";
import { basename, join, sep } from "node:path";
import type { Ctx } from "../ctx";
import { factoryDir, fpath } from "../ctx";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { EfkError } from "../errors";
import { replay } from "../replay";
import { planReviewPath } from "../plan-review";
import { buildView, type View } from "./model";
import { PAGE } from "./page";
import { followFile, parseActivityLine, readLastBytes, tailLines } from "./tail";

type Client = { closed: boolean; send: (event: string, data?: unknown) => void; close: () => void };

type Verdict = {
  pass: boolean | null;
  l1: unknown[] | null;
  l2: unknown[] | null;
  unreadable: boolean;
};

type GithubRepo = { owner: string; repo: string };

const TASK_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const FILE_LIMIT = 64 * 1024;

const sse = (event: string, data?: unknown) => {
  if (data === undefined) return `event: ${event}\n\n`;
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
};

function hostOk(hostHeader: string | null, port: number): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function toView(ctx: Ctx, seq?: number): View {
  const cfg = loadConfig(ctx);
  const events = readEvents(ctx);
  return buildView(cfg, events, seq, undefined, { root: ctx.root });
}

function safeReadTail(baseDir: string, relDir: string, id: string, fileName: string): { text: string | null; unreadable: boolean } {
  const root = join(baseDir, relDir);
  if (!existsSync(root)) return { text: null, unreadable: false };
  const resolvedRoot = realpathSync(root);
  const filePath = join(root, id, fileName);
  if (!existsSync(filePath)) return { text: null, unreadable: false };
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return { text: null, unreadable: true };
    const real = realpathSync(filePath);
    const prefix = `${resolvedRoot}${sep}`;
    if (real !== resolvedRoot && !real.startsWith(prefix)) return { text: null, unreadable: true };
    const body = readLastBytes(real, FILE_LIMIT);
    return { text: body ?? "", unreadable: false };
  } catch {
    return { text: null, unreadable: true };
  }
}

function parseVerdict(raw: string | null): Verdict {
  if (raw === null) return { pass: null, l1: null, l2: null, unreadable: false };
  try {
    const v = JSON.parse(raw) as { pass?: unknown; l1?: unknown; l2?: unknown };
    return {
      pass: typeof v.pass === "boolean" ? v.pass : null,
      l1: Array.isArray(v.l1) ? v.l1 : null,
      l2: Array.isArray(v.l2) ? v.l2 : null,
      unreadable: false,
    };
  } catch {
    return { pass: null, l1: null, l2: null, unreadable: true };
  }
}

function parsePrNumber(raw: string | null): number | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { number?: unknown };
    return typeof parsed.number === "number" ? parsed.number : null;
  } catch {
    return null;
  }
}

function parseGithubRepo(remote: string | null): GithubRepo | null {
  if (!remote) return null;
  const value = remote.trim();
  const https = /^https:\/\/github\.com\/([^/]+)\/([^/.]+)(?:\.git)?$/i.exec(value);
  if (https) return { owner: https[1] ?? "", repo: https[2] ?? "" };
  const ssh = /^git@github\.com:([^/]+)\/([^/.]+)(?:\.git)?$/i.exec(value);
  if (ssh) return { owner: ssh[1] ?? "", repo: ssh[2] ?? "" };
  return null;
}

function readOriginRemote(root: string): string | null {
  try {
    return execSync("git remote get-url origin", { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

function taskDetails(ctx: Ctx, taskId: string, prBaseUrl: string | null, seq?: number) {
  const upto = seq ?? Number.POSITIVE_INFINITY;
  const allEvents = readEvents(ctx);
  const events = allEvents.filter((e) => e.seq <= upto);
  const board = replay(events);
  if (!board.tasks[taskId]) return null;

  const taskEvents = events.filter((e) => e.task_id === taskId);
  if (taskEvents.length === 0) return null;

  const runIds = [...new Set(taskEvents.map((e) => e.run_id).filter((runId): runId is string => typeof runId === "string" && TASK_ID_RE.test(runId)))];

  const attempts = runIds.map((runId) => {
    const runEvents = taskEvents.filter((e) => e.run_id === runId);
    const first = runEvents[0];
    const plan_id = first?.plan_id ?? board.tasks[taskId]?.plan_id ?? "";
    const tier = first?.tier ?? board.tasks[taskId]?.tier ?? "AUTO";

    const claimed = runEvents.find((e) => e.event === "claimed");
    const submitted = runEvents.find((e) => e.event === "submitted");
    const verified = runEvents.find((e) => e.event === "verified_pass" || e.event === "verified_fail");

    const build_ms = claimed && submitted ? Date.parse(submitted.ts) - Date.parse(claimed.ts) : null;
    const verify_ms = submitted && verified ? Date.parse(verified.ts) - Date.parse(submitted.ts) : null;

    const verdictRead = safeReadTail(factoryDir(ctx), "runs", runId, "verdict.json");
    const reviewRead = safeReadTail(factoryDir(ctx), "runs", runId, "review.json");
    const verdict = parseVerdict(verdictRead.text);

    const unreadable = verdict.unreadable || verdictRead.unreadable || reviewRead.unreadable || (reviewRead.text !== null && (() => {
      try {
        JSON.parse(reviewRead.text);
        return false;
      } catch {
        return true;
      }
    })());

    const model = claimed?.model ?? submitted?.model ?? verified?.model ?? null;

    const unreadableFiles: string[] = [];
    if (verdict.unreadable || verdictRead.unreadable) unreadableFiles.push("verdict.json");
    if (reviewRead.unreadable) unreadableFiles.push("review.json");
    if (reviewRead.text !== null) {
      try {
        JSON.parse(reviewRead.text);
      } catch {
        if (!unreadableFiles.includes("review.json")) unreadableFiles.push("review.json");
      }
    }

    return {
      run_id: runId,
      model,
      build_ms,
      verify_ms,
      pass: verdict.pass,
      l1: verdict.l1,
      l2: verdict.l2,
      unreadable,
      unreadable_files: unreadableFiles,
      _meta: { plan_id, tier },
    };
  });

  const latestRunId = runIds[runIds.length - 1] ?? null;
  const progressRead = latestRunId ? safeReadTail(factoryDir(ctx), "runs", latestRunId, "progress.md") : { text: null, unreadable: false };
  const workerRead = latestRunId ? safeReadTail(factoryDir(ctx), "runs", latestRunId, "worker.log") : { text: null, unreadable: false };
  const prRead = latestRunId ? safeReadTail(factoryDir(ctx), "artifacts", latestRunId, "pr.json") : { text: null, unreadable: false };

  const plan_id = board.tasks[taskId]?.plan_id ?? attempts.at(-1)?._meta.plan_id ?? "";
  const tier = board.tasks[taskId]?.tier ?? attempts.at(-1)?._meta.tier ?? "AUTO";

  return {
    task_id: taskId,
    plan_id,
    tier,
    attempts: attempts.map((a) => ({
      run_id: a.run_id,
      model: a.model,
      build_ms: a.build_ms,
      verify_ms: a.verify_ms,
      pass: a.pass,
      l1: a.l1,
      l2: a.l2,
      unreadable: a.unreadable,
    })),
    pr: parsePrNumber(prRead.text),
    pr_url: (() => {
      const n = parsePrNumber(prRead.text);
      if (!n || !prBaseUrl) return null;
      return `${prBaseUrl}/pull/${n}`;
    })(),
    progress_tail: tailLines(progressRead.text, 20),
    progress_unreadable: progressRead.unreadable,
    progress_missing: progressRead.text === null,
    worker_unreadable: workerRead.unreadable,
    pr_unreadable: prRead.unreadable,
    events: taskEvents,
  };
}

function planDetails(ctx: Ctx, planId: string) {
  const board = replay(readEvents(ctx));
  const plan = board.plans[planId];
  if (!plan) return null;

  const reviewPath = planReviewPath(ctx, planId, plan.latest_sha256);
  let chosenReviewPath = reviewPath && existsSync(reviewPath) ? reviewPath : null;
  if (!chosenReviewPath) {
    const reviewRoot = fpath(ctx, "plan-reviews", planId);
    if (existsSync(reviewRoot)) {
      const dirs = readdirSync(reviewRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      for (let i = dirs.length - 1; i >= 0; i -= 1) {
        const candidate = join(reviewRoot, dirs[i]!, "plan-review.json");
        if (existsSync(candidate)) {
          chosenReviewPath = candidate;
          break;
        }
      }
    }
  }

  let review: { verdict: "pass" | "fail"; reviewer: string | null; findings: Array<{ id: string; severity: string; text: string }> } | null = null;

  if (chosenReviewPath) {
    try {
      const parsed = JSON.parse(readFileSync(chosenReviewPath, "utf8")) as { findings?: unknown };
      const findings = Array.isArray(parsed.findings)
        ? parsed.findings.filter((row): row is { id: string; severity: string; text: string } => {
          if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
          const r = row as Record<string, unknown>;
          return typeof r.id === "string" && typeof r.severity === "string" && typeof r.text === "string";
        }).map((row) => ({ id: row.id, severity: row.severity, text: row.text }))
        : [];
      review = { verdict: plan.review_verdict === "pass" ? "pass" : "fail", reviewer: plan.reviewer_model, findings };
    } catch {
      review = null;
    }
  }

  return { plan_id: planId, review };
}

export function startWatch(ctx: Ctx, port: number, options: { pingMs?: number; factoryId?: string } = {}): { port: number; hostname: string; stop: () => void } {
  const eventsPath = fpath(ctx, "events.jsonl");
  const pingMs = options.pingMs ?? 15000;
  const remote = readOriginRemote(ctx.root);
  const github = parseGithubRepo(remote);
  const prBaseUrl = github ? `https://github.com/${github.owner}/${github.repo}` : null;

  const clients = new Set<Client>();
  const followers = new Map<string, { stop: () => void; lines: string[] }>();
  let closed = false;
  let lastSeq = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  const sendAll = (event: string, data?: unknown) => {
    for (const c of clients) {
      if (c.closed) {
        clients.delete(c);
        continue;
      }
      try {
        c.send(event, data);
      } catch {
        c.close();
        clients.delete(c);
      }
    }
  };

  const syncFollowers = () => {
    const events = readEvents(ctx);
    const board = replay(events);
    const active = new Set<string>();
    for (const t of Object.values(board.tasks)) {
      if (t.run_id && (t.status === "claimed" || t.status === "submitted")) active.add(t.run_id);
    }

    for (const runId of active) {
      if (followers.has(runId)) continue;
      const lines: string[] = [];
      const pushes: Array<() => void> = [];
      for (const file of ["worker.log", "pr-gates.log"] as const) {
        const full = fpath(ctx, "runs", runId, file);
        pushes.push(
          followFile(full, (line) => {
            const parsed = parseActivityLine(line);
            const kind = file === "pr-gates.log" ? ("gate" as const) : parsed.kind;
            if (!parsed.line) return;
            lines.push(parsed.line);
            if (lines.length > 200) lines.shift();
            sendAll("activity", { run_id: runId, ts: new Date().toISOString(), kind, line: parsed.line });
          }),
        );
      }
      followers.set(runId, {
        lines,
        stop: () => pushes.forEach((s) => s()),
      });
    }

    for (const [runId, f] of followers.entries()) {
      if (active.has(runId)) continue;
      f.stop();
      followers.delete(runId);
    }
  };

  const publishView = () => {
    try {
      const view = toView(ctx);
      view.reset = view.seq < lastSeq;
      lastSeq = view.seq;
      syncFollowers();
      sendAll("view", view);
    } catch (e) {
      const err = e instanceof EfkError ? { code: e.code, message: e.message } : { code: "WATCH_ERROR", message: (e as Error).message };
      sendAll("error", err);
    }
  };

  const queuePublish = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      if (!closed) publishView();
    }, 100);
  };

  let server: Bun.Server<unknown>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch(req) {
        const url = new URL(req.url);
        if (!hostOk(req.headers.get("host"), server.port ?? port)) return new Response("forbidden", { status: 403 });
        if (req.method !== "GET") return new Response("method not allowed", { status: 405 });

        if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
        if (url.pathname === "/api/identity") {
          return Response.json({ root: realpathSync(ctx.root) });
        }
        if (url.pathname === "/api/view") {
          const seqRaw = url.searchParams.get("seq");
          const seq = seqRaw ? Number(seqRaw) : undefined;
          try {
            const view = toView(ctx, Number.isFinite(seq) ? seq : undefined);
            return Response.json(view);
          } catch (e) {
            if (e instanceof EfkError) return Response.json({ error_code: e.code, message: e.message }, { status: 500 });
            return Response.json({ error_code: "WATCH_ERROR", message: (e as Error).message }, { status: 500 });
          }
        }
        if (url.pathname.startsWith("/api/plan/")) {
          const raw = url.pathname.slice("/api/plan/".length);
          if (raw.includes("/") || !TASK_ID_RE.test(raw)) return new Response("not found", { status: 404 });
          const details = planDetails(ctx, raw);
          if (!details) return new Response("not found", { status: 404 });
          return Response.json(details);
        }
        if (url.pathname.startsWith("/api/task/")) {
          const raw = url.pathname.slice("/api/task/".length);
          if (raw.includes("/") || !TASK_ID_RE.test(raw)) return new Response("not found", { status: 404 });
          const seqRaw = url.searchParams.get("seq");
          const seq = seqRaw ? Number(seqRaw) : undefined;
          const details = taskDetails(ctx, raw, prBaseUrl, Number.isFinite(seq) ? seq : undefined);
          if (!details) return new Response("not found", { status: 404 });
          return Response.json(details);
        }
        if (url.pathname === "/api/stream") {
          let cleanup: (() => void) | null = null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              let ping: ReturnType<typeof setInterval> | null = null;
              const client: Client = {
                closed: false,
                send(event: string, data?: unknown) {
                  if (client.closed) return;
                  try {
                    controller.enqueue(enc.encode(sse(event, data)));
                  } catch {
                    cleanup?.();
                  }
                },
                close() {
                  cleanup?.();
                },
              };

              cleanup = () => {
                if (client.closed) return;
                client.closed = true;
                if (ping) {
                  clearInterval(ping);
                  ping = null;
                }
                clients.delete(client);
                try {
                  controller.close();
                } catch {
                  // stream already closed
                }
              };

              clients.add(client);

              try {
                const view = toView(ctx);
                lastSeq = Math.max(lastSeq, view.seq);
                client.send("view", view);
                syncFollowers();
              } catch (e) {
                const err = e instanceof EfkError ? { code: e.code, message: e.message } : { code: "WATCH_ERROR", message: (e as Error).message };
                client.send("error", err);
              }

              ping = setInterval(() => {
                if (client.closed) return;
                try {
                  controller.enqueue(enc.encode(": ping\n\n"));
                } catch {
                  cleanup?.();
                }
              }, pingMs);
            },
            cancel(reason) {
              void reason;
              cleanup?.();
            },
          });
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
      error(error) {
        return Response.json({ error_code: "WATCH_ERROR", message: error.message }, { status: 500 });
      },
    });
  } catch (e) {
    const m = (e as Error).message;
    if (m.includes("EADDRINUSE") || m.includes("in use")) {
      const remediation = options.factoryId
        ? `Run \`efk factories reassign-port ${options.factoryId}\`.`
        : "Run `efk watch --port <other>`.";
      throw new EfkError("PORT_IN_USE", `port ${port} is already in use`, remediation);
    }
    throw e;
  }

  const boundPort = server.port ?? port;
  process.stderr.write(`efk watch → http://127.0.0.1:${boundPort}\n`);

  let lastSize = existsSync(eventsPath) ? statSync(eventsPath).size : -1;
  let lastMtime = existsSync(eventsPath) ? statSync(eventsPath).mtimeMs : -1;
  const dirWatch = fsWatch(factoryDir(ctx), { persistent: false }, (_event, name) => {
    if (!name || basename(String(name)) !== "events.jsonl") return;
    queuePublish();
  });
  const poll = setInterval(() => {
    const st = existsSync(eventsPath) ? statSync(eventsPath) : null;
    const size = st?.size ?? -1;
    const mtime = st?.mtimeMs ?? -1;
    if (size !== lastSize || mtime !== lastMtime) {
      lastSize = size;
      lastMtime = mtime;
      queuePublish();
    }
  }, 250);

  const stop = () => {
    closed = true;
    if (debounce) clearTimeout(debounce);
    clearInterval(poll);
    dirWatch.close();
    for (const f of followers.values()) f.stop();
    followers.clear();
    for (const c of clients) c.close();
    clients.clear();
    server.stop(true);
  };

  return { port: boundPort, hostname: "127.0.0.1", stop };
}

export async function watch(ctx: Ctx, port: number, options: { factoryId?: string } = {}): Promise<void> {
  const srv = startWatch(ctx, port, options);
  await new Promise<void>((resolve) => {
    const done = () => {
      srv.stop();
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}
