import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fpath } from "../src/ctx";
import { EfkError } from "../src/errors";
import { startWatch } from "../src/watch/server";
import { cli, mkCtx } from "./helpers";

type ServerHandle = { port: number; hostname: string; stop: () => Promise<void> };
const servers: ServerHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop();
  }
});

const setup = async (fixture = "s1s2.events.jsonl", uptoSeq?: number) => {
  const ctx = mkCtx();
  const initRes = await cli(ctx, "init", "--from", "templates/draft.example.yaml");
  expect(initRes.code).toBe(0);
  const raw = readFileSync(`test/fixtures/watch/${fixture}`, "utf8").trim().split("\n");
  const sliced = uptoSeq === undefined ? raw : raw.filter((line) => (JSON.parse(line) as { seq: number }).seq <= uptoSeq);
  writeFileSync(fpath(ctx, "events.jsonl"), `${sliced.join("\n")}\n`);
  return ctx;
};

const makeSseReader = (res: Response) => {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("missing body");
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "message";

  const parse = (): { event: string; data: string } | null => {
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) return { event: eventName, data: line.slice(5).trim() };
    }
    return null;
  };

  return {
    async next(timeoutMs = 3000): Promise<{ event: string; data: string }> {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const parsed = parse();
        if (parsed) return parsed;
        const remaining = end - Date.now();
        const chunk = await Promise.race([
          reader.read(),
          delay(remaining).then(() => "timeout" as const),
        ]);
        if (chunk === "timeout") throw new Error("timeout waiting for event");
        if (chunk.done) break;
        buf += decoder.decode(chunk.value);
      }
      throw new Error("timeout waiting for event");
    },
  };
};

const lockRecovered = (seq: number) =>
  `${JSON.stringify({
    ts: "2026-11-06T22:07:00.000Z",
    seq,
    event: "LOCK_RECOVERED",
    state_version: 14,
    attempt: null,
    duration_ms: null,
    plan_id: null,
    task_id: null,
    run_id: null,
    lineage_id: null,
    role: null,
    stage: null,
    tier: null,
    status: null,
    contract_sha256: null,
    harness: null,
    model: null,
    gate_status: null,
    error_code: null,
    missing_capability: null,
    artifacts_sha256: null,
  })}\n`;

const nextMatching = async (
  sse: ReturnType<typeof makeSseReader>,
  predicate: (frame: { event: string; data: string }) => boolean,
  timeoutMs: number,
): Promise<{ event: string; data: string }> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const frame = await sse.next(end - Date.now());
    if (predicate(frame)) return frame;
  }
  throw new Error("timeout waiting for matching frame");
};

describe("watch server", () => {
  test("serves html, view json, seq snapshots, sse updates, method checks, hostname", async () => {
    const ctx = await setup();
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const root = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")?.includes("text/html")).toBe(true);
    expect((await root.text()).includes("<svg")).toBe(true);

    const view = await fetch(`http://127.0.0.1:${server.port}/api/view`);
    expect(view.status).toBe(200);
    expect(((await view.json()) as { stages: unknown[] }).stages.length).toBe(4);

    const seq1 = await fetch(`http://127.0.0.1:${server.port}/api/view?seq=1`);
    expect(seq1.status).toBe(200);
    expect(((await seq1.json()) as { seq: number }).seq).toBe(1);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    expect(stream.status).toBe(200);
    const sse = makeSseReader(stream);
    await sse.next();

    appendFileSync(fpath(ctx, "events.jsonl"), lockRecovered(15));
    const frame = await sse.next();
    expect(frame.event).toBe("view");
    expect((JSON.parse(frame.data) as { seq: number }).seq).toBe(15);

    const post = await fetch(`http://127.0.0.1:${server.port}/api/view`, { method: "POST" });
    expect(post.status).toBe(405);

    expect(server.hostname).toBe("127.0.0.1");
  });

  test("latency under 500ms", async () => {
    const ctx = await setup();
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    const sse = makeSseReader(stream);
    await sse.next();

    const started = Date.now();
    appendFileSync(fpath(ctx, "events.jsonl"), lockRecovered(15));
    const frame = await sse.next();
    expect(frame.event).toBe("view");
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("private file changes do not emit activity", async () => {
    const ctx = await setup();
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    const sse = makeSseReader(stream);
    await sse.next();

    const progress = fpath(ctx, "runs", "s2-run-telemetry.build-a1", "progress.md");
    mkdirSync(dirname(progress), { recursive: true });
    writeFileSync(progress, "start\n");
    appendFileSync(progress, "private\n");

    await expect(nextMatching(sse, (f) => f.event === "activity", 1000)).rejects.toThrow();
  });

  test("corrupt log emits error frame and /api/view 500", async () => {
    const ctx = await setup();
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    const sse = makeSseReader(stream);
    await sse.next();

    appendFileSync(fpath(ctx, "events.jsonl"), "{bad json}\n");
    const frame = await nextMatching(sse, (f) => {
      try {
        return (JSON.parse(f.data) as { code?: string }).code === "EVENT_LOG_CORRUPT";
      } catch {
        return false;
      }
    }, 3000);
    expect(frame.event).toBe("error");
    expect((JSON.parse(frame.data) as { code: string }).code).toBe("EVENT_LOG_CORRUPT");

    const v = await fetch(`http://127.0.0.1:${server.port}/api/view`);
    expect(v.status).toBe(500);
    expect((await v.json()) as { code: string }).toMatchObject({ code: "EVENT_LOG_CORRUPT" });

    const root = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(root.status).toBe(200);
  });

  test("activity frames stream from claimed run worker.log", async () => {
    const ctx = await setup("s1s2.events.jsonl", 11);
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    const sse = makeSseReader(stream);
    await sse.next();

    const worker = fpath(ctx, "runs", "s2-run-telemetry.build-a1", "worker.log");
    mkdirSync(dirname(worker), { recursive: true });
    appendFileSync(worker, "editing src/commands/doctor.ts\n");

    const frame = await nextMatching(sse, (f) => f.event === "activity", 1000);
    const data = JSON.parse(frame.data) as { run_id: string; kind: string; line: string };
    expect(data.run_id).toBe("s2-run-telemetry.build-a1");
    expect(data.kind).toBe("text");
    expect(data.line).toContain("editing src/commands/doctor.ts");
  });

  test("host check, reset frame, and port in use", async () => {
    const ctx = await setup();
    const server = await startWatch(ctx, 0);
    servers.push(server);

    const denied = await fetch(`http://127.0.0.1:${server.port}/api/view`, { headers: { Host: "evil.example" } });
    expect(denied.status).toBe(403);

    const stream = await fetch(`http://127.0.0.1:${server.port}/api/stream`);
    const sse = makeSseReader(stream);
    await sse.next();

    truncateSync(fpath(ctx, "events.jsonl"), 0);
    const reset = await sse.next();
    expect(reset.event).toBe("view");
    expect((JSON.parse(reset.data) as { seq: number; reset: boolean })).toMatchObject({ seq: 0, reset: true });

    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const addr = blocker.address();
    const blockedPort = typeof addr === "object" && addr ? addr.port : null;
    expect(blockedPort).not.toBeNull();

    try {
      await startWatch(ctx, blockedPort as number);
      throw new Error("expected port conflict");
    } catch (e) {
      expect(e).toBeInstanceOf(EfkError);
      const err = e as EfkError;
      expect(err.code).toBe("PORT_IN_USE");
      expect(err.remediation).toContain("efk watch --port <other>");
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
