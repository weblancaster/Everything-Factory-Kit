import { watch as fsWatch } from "node:fs";
import { statSync } from "node:fs";
import { fpath, type Ctx } from "../ctx";
import { EfkError } from "../errors";
import { loadConfig } from "../config";
import { readEvents } from "../events";
import { buildView, type View } from "./model";
import { PAGE } from "./page";
import { followFile, parseActivityLine, type Follower } from "./tail";

type StreamClient = {
  send: (event: "view" | "error" | "activity", data: unknown) => void;
  ping: () => void;
  close: () => void;
};

type ActiveRunTail = {
  runId: string;
  followers: Follower[];
  buffer: { ts: string; kind: "tool" | "text" | "gate"; line: string }[];
};

export type WatchServer = {
  port: number;
  hostname: "127.0.0.1";
  stop: () => Promise<void>;
};

export async function watch(ctx: Ctx, port: number): Promise<void> {
  const server = await startWatch(ctx, port);
  process.stderr.write(`efk watch → http://127.0.0.1:${server.port}\n`);
  await new Promise<void>(() => {});
}

const hostAllowed = (host: string | null, port: number): boolean => {
  if (!host) return true;
  const value = host.trim().toLowerCase();
  return value === `127.0.0.1:${port}` || value === `localhost:${port}` || value === "127.0.0.1" || value === "localhost";
};

export async function startWatch(ctx: Ctx, port: number): Promise<WatchServer> {
  const cfg = loadConfig(ctx);
  const clients = new Set<StreamClient>();
  const encoder = new TextEncoder();
  const eventsPath = fpath(ctx, "events.jsonl");
  const activeTails = new Map<string, ActiveRunTail>();
  let lastSeq = 0;
  let lastSize = 0;
  let lastMtime = 0;
  let closed = false;
  let debounceTimer: Timer | null = null;

  const makeView = (uptoSeq?: number): View => buildView(cfg, readEvents(ctx), uptoSeq, ctx.now());

  const broadcast = (event: "view" | "error" | "activity", data: unknown) => {
    for (const c of clients) c.send(event, data);
  };

  const syncActiveTails = (view: View) => {
    const activeRunIds = new Set(
      view.tokens
        .filter((t) => (t.status === "claimed" || t.status === "submitted") && t.task_id.startsWith("plan:") === false)
        .map((t) => `${t.task_id}-a${t.attempt}`),
    );

    for (const [runId, tail] of activeTails.entries()) {
      if (activeRunIds.has(runId)) continue;
      for (const f of tail.followers) f.stop();
      activeTails.delete(runId);
    }

    for (const runId of activeRunIds) {
      if (activeTails.has(runId)) continue;
      const buffer: { ts: string; kind: "tool" | "text" | "gate"; line: string }[] = [];
      const paths = [fpath(ctx, "runs", runId, "worker.log"), fpath(ctx, "runs", runId, "pr-gates.log")];
      const followers = paths.map((path) =>
        followFile(path, (line) => {
          const parsed = parseActivityLine(path, line);
          const frame = { run_id: runId, ts: ctx.now().toISOString(), kind: parsed.kind, line: parsed.line };
          buffer.push({ ts: frame.ts, kind: frame.kind, line: frame.line });
          if (buffer.length > 200) buffer.shift();
          broadcast("activity", frame);
        }),
      );
      activeTails.set(runId, { runId, followers, buffer });
    }
  };

  const emitView = () => {
    try {
      const view = makeView();
      const reset = view.seq < lastSeq;
      lastSeq = view.seq;
      syncActiveTails(view);
      const payload: View = reset ? { ...view, reset: true } : { ...view, reset: false };
      broadcast("view", payload);
    } catch (e) {
      if (e instanceof EfkError) {
        broadcast("error", { code: e.code, message: e.message });
        return;
      }
      throw e;
    }
  };

  const scheduleEmit = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => emitView(), 100);
  };

  try {
    const st = statSync(eventsPath);
    lastSize = st.size;
    lastMtime = st.mtimeMs;
  } catch {
    lastSize = 0;
    lastMtime = 0;
  }

  const watcher = fsWatch(eventsPath, () => scheduleEmit());
  watcher.on("error", () => {
    /* ignored; poll fallback handles changes */
  });

  const poll = setInterval(() => {
    try {
      const st = statSync(eventsPath);
      const changed = st.size !== lastSize || st.mtimeMs !== lastMtime;
      lastSize = st.size;
      lastMtime = st.mtimeMs;
      if (changed) scheduleEmit();
    } catch {
      if (lastSize !== 0 || lastMtime !== 0) {
        lastSize = 0;
        lastMtime = 0;
        scheduleEmit();
      }
    }
  }, 250);

  const ping = setInterval(() => {
    for (const c of clients) c.ping();
  }, 15_000);

  let bunServer: ReturnType<typeof Bun.serve>;
  let boundPort = port;
  try {
    bunServer = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch(req) {
        if (req.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
        const reqHost = req.headers.get("host");
        if (!hostAllowed(reqHost, boundPort)) return new Response("Forbidden", { status: 403 });

        const url = new URL(req.url);
        if (url.pathname === "/") {
          return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (url.pathname === "/api/view") {
          try {
            const seqRaw = url.searchParams.get("seq");
            const seq = seqRaw ? Number(seqRaw) : undefined;
            if (seqRaw && !Number.isFinite(seq)) return new Response(JSON.stringify({ code: "BAD_REQUEST", message: "invalid seq" }), { status: 400, headers: { "content-type": "application/json" } });
            const v = makeView(seq);
            const reset = v.seq < lastSeq;
            if (seq === undefined) lastSeq = v.seq;
            return new Response(JSON.stringify({ ...v, reset }), { status: 200, headers: { "content-type": "application/json" } });
          } catch (e) {
            if (e instanceof EfkError) {
              return new Response(JSON.stringify({ code: e.code, message: e.message }), { status: 500, headers: { "content-type": "application/json" } });
            }
            throw e;
          }
        }
        if (url.pathname === "/api/stream") {
          let client: StreamClient | null = null;
          const stream = new ReadableStream({
            start(controller) {
              const send = (event: "view" | "error" | "activity", data: unknown) => {
                controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
              };
              client = {
                send,
                ping: () => controller.enqueue(encoder.encode(`: ping\n\n`)),
                close: () => controller.close(),
              };
              clients.add(client);
              try {
                const v = makeView();
                lastSeq = v.seq;
                send("view", { ...v, reset: false });
              } catch (e) {
                if (e instanceof EfkError) send("error", { code: e.code, message: e.message });
              }
            },
            cancel() {
              if (client) clients.delete(client);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
      error(err) {
        return new Response(`Internal error: ${String(err)}`, { status: 500 });
      },
    });
  } catch (e) {
    const msg = String(e);
    const code = (e as { code?: string }).code;
    if (code === "EADDRINUSE" || msg.includes("EADDRINUSE") || msg.includes("address already in use") || msg.includes(" in use")) {
      watcher.close();
      clearInterval(poll);
      clearInterval(ping);
      throw new EfkError("PORT_IN_USE", `port ${port} is already in use`, "Use `efk watch --port <other>`. ");
    }
    throw e;
  }

  boundPort = bunServer.port ?? port;

  return {
    port: boundPort,
    hostname: "127.0.0.1",
    stop: async () => {
      if (closed) return;
      closed = true;
      watcher.close();
      clearInterval(poll);
      clearInterval(ping);
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const tail of activeTails.values()) for (const f of tail.followers) f.stop();
      activeTails.clear();
      for (const c of clients) c.close();
      bunServer.stop(true);
    },
  };
}
