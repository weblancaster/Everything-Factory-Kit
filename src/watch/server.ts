import { existsSync, mkdirSync, statSync, watch as fsWatch } from "node:fs";
import { basename } from "node:path";
import type { Ctx } from "../ctx";
import { factoryDir, fpath } from "../ctx";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { EfkError } from "../errors";
import { replay } from "../replay";
import { buildView, type View } from "./model";
import { PAGE } from "./page";
import { followFile, parseActivityLine } from "./tail";

type Client = { closed: boolean; send: (event: string, data?: unknown) => void; close: () => void };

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
  return buildView(cfg, events, seq);
}

export function startWatch(ctx: Ctx, port: number, options: { pingMs?: number } = {}): { port: number; hostname: string; stop: () => void } {
  const eventsPath = fpath(ctx, "events.jsonl");
  const runsDir = fpath(ctx, "runs");
  const pingMs = options.pingMs ?? 15000;
  mkdirSync(runsDir, { recursive: true });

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
    if (m.includes("EADDRINUSE") || m.includes("in use")) throw new EfkError("PORT_IN_USE", `port ${port} is already in use`, "Run `efk watch --port <other>`.");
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

export async function watch(ctx: Ctx, port: number): Promise<void> {
  const srv = startWatch(ctx, port);
  await new Promise<void>((resolve) => {
    const done = () => {
      srv.stop();
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}
