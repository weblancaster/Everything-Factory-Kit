import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fpath } from "../src/ctx";
import { EfkError } from "../src/errors";
import { readEvents } from "../src/events";
import { sha256 } from "../src/hash";
import { replay } from "../src/replay";
import { planReviewPath } from "../src/plan-review";
import { startWatch } from "../src/watch/server";
import { cli, draft, env, mkCtx } from "./helpers";

const fixtureEvents = readFileSync("test/fixtures/watch/s1s2.events.jsonl", "utf8").trim();

async function setupWithEvents(events = fixtureEvents) {
  const ctx = mkCtx();
  const template = draft(ctx);
  const init = await cli(ctx, "init", "--from", template);
  expect(init.code).toBe(0);
  writeFileSync(fpath(ctx, "efk.yaml"), readFileSync("test/fixtures/watch/efk.yaml", "utf8"));
  writeFileSync(fpath(ctx, "events.jsonl"), events ? `${events}\n` : "");
  mkdirSync(fpath(ctx, "runs"), { recursive: true });
  return ctx;
}

type SseFrame = { event: string; data: string };
const sseBuf = new WeakMap<ReadableStreamDefaultReader<Uint8Array>, string>();

async function nextFrame(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs = 3000): Promise<SseFrame> {
  const decoder = new TextDecoder();
  let buf = sseBuf.get(reader) ?? "";

  const readOne = async (): Promise<SseFrame> => {
    while (true) {
      const boundary = buf.search(/\r?\n\r?\n/);
      if (boundary !== -1) {
        const raw = buf.slice(0, boundary);
        const step = /\r?\n\r?\n/.exec(buf.slice(boundary))?.[0].length ?? 2;
        buf = buf.slice(boundary + step);
        sseBuf.set(reader, buf);
        if (raw.startsWith(":")) continue;
        const event = /event: (.+)/.exec(raw)?.[1] ?? "message";
        const data = /data: (.+)/.exec(raw)?.[1] ?? "";
        return { event, data };
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("stream ended");
      buf += decoder.decode(chunk.value, { stream: true });
    }
  };

  return await Promise.race([
    readOne(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), timeoutMs)),
  ]);
}

const servers: Array<{ stop: () => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.stop();
});

function snapshotFactory(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel = "") => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      const abs = join(dir, e.name);
      const st = lstatSync(abs);
      if (e.isSymbolicLink()) {
        out.push(`${nextRel}|symlink|${readlinkSync(abs)}`);
        continue;
      }
      if (e.isDirectory()) {
        out.push(`${nextRel}|dir|${Math.round(st.mtimeMs)}`);
        walk(abs, nextRel);
      } else {
        out.push(`${nextRel}|file|${st.size}|${Math.round(st.mtimeMs)}`);
      }
    }
  };
  walk(join(root, ".factory"));
  return out;
}

function trackUnhandled() {
  const uncaught: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUnhandled);
  return {
    uncaught,
    unhandled,
    restore() {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

describe("watch server", () => {
  test("serves page and api view", async () => {
    const ctx = await setupWithEvents();
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("prefers-reduced-motion");
    expect(html).toContain('role="tablist"');
    expect(html).toContain("you approve");
    expect(html).toContain("you release");
    expect(html).toContain("Need a look only");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Reconnecting");
    expect(html).toContain("No plans yet");
    expect(html).toContain("Couldn't read");
    const scriptBodies = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(scriptBodies.length).toBeGreaterThan(0);
    for (const body of scriptBodies) expect(() => new Function(body)).not.toThrow();
    const headerStart = html.indexOf("<header");
    const headerEnd = html.indexOf("</header>");
    const header = html.slice(headerStart, headerEnd);
    expect((header.match(/>Live</g) || []).length).toBe(1);

    const view = await fetch(`${base}/api/view`);
    expect(view.status).toBe(200);
    const json = (await view.json()) as { stages: unknown[]; seq: number };
    expect(json.stages.length).toBe(4);
    expect(json.seq).toBe(14);

    const at1 = await fetch(`${base}/api/view?seq=1`);
    expect(at1.status).toBe(200);
    const j1 = (await at1.json()) as { seq: number };
    expect(j1.seq).toBe(1);

    const post = await fetch(`${base}/api/view`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(srv.hostname).toBe("127.0.0.1");
  });

  test("stream publishes new view on append", async () => {
    const ctx = await setupWithEvents("{}");
    writeFileSync(fpath(ctx, "events.jsonl"), "");
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();

    const first = await nextFrame(reader);
    expect(first.event).toBe("view");

    const line = JSON.stringify({
      ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "plan_added", state_version: 1, attempt: null, duration_ms: null,
      plan_id: "p1", task_id: null, run_id: null, lineage_id: null, role: null, stage: null, tier: "FOUNDER", status: null,
      contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
    });
    writeFileSync(fpath(ctx, "events.jsonl"), `${line}\n`);

    const second = await nextFrame(reader);
    expect(second.event).toBe("view");
    expect((JSON.parse(second.data) as { seq: number }).seq).toBe(1);
  });

  test("latency under 500ms", async () => {
    const ctx = await setupWithEvents("");
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();
    await nextFrame(reader);

    const start = Date.now();
    const line = JSON.stringify({
      ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "plan_added", state_version: 1, attempt: null, duration_ms: null,
      plan_id: "p2", task_id: null, run_id: null, lineage_id: null, role: null, stage: null, tier: "FOUNDER", status: null,
      contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
    });
    writeFileSync(fpath(ctx, "events.jsonl"), `${line}\n`);

    const frame = await nextFrame(reader);
    expect(frame.event).toBe("view");
    const ms = Date.now() - start;
    expect(ms).toBeLessThan(500);
  });

  test("private progress.md does not emit activity", async () => {
    const ctx = await setupWithEvents(readFileSync("test/fixtures/watch/fail-loop.events.jsonl", "utf8").trim().split("\n").slice(0, 4).join("\n"));
    const runDir = fpath(ctx, "runs", "s3-fail-loop.build-a1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "worker.log"), "");
    writeFileSync(join(runDir, "progress.md"), "");

    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();
    await nextFrame(reader);

    writeFileSync(join(runDir, "progress.md"), "secret\n");
    const timeout = Promise.race([
      nextFrame(reader, 1000).then((f) => f.event === "activity").catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    expect(await timeout).toBe(false);
  });

  test("missing run dir does not emit unreadable error and server stays live", async () => {
    const events = [
      JSON.stringify({
        ts: "2026-11-07T00:00:00.000Z",
        seq: 1,
        event: "task_queued",
        state_version: 1,
        attempt: 1,
        duration_ms: null,
        plan_id: "p1",
        task_id: "t1",
        run_id: null,
        lineage_id: null,
        role: "engineer",
        stage: "PRODUCE",
        tier: "FOUNDER",
        status: "queued",
        contract_sha256: null,
        harness: null,
        model: null,
        gate_status: null,
        error_code: null,
        missing_capability: null,
        artifacts_sha256: null,
      }),
      JSON.stringify({
        ts: "2026-11-07T00:01:00.000Z",
        seq: 2,
        event: "claimed",
        state_version: 1,
        attempt: 1,
        duration_ms: null,
        plan_id: "p1",
        task_id: "t1",
        run_id: "run-missing-dir",
        lineage_id: null,
        role: "engineer",
        stage: "PRODUCE",
        tier: "FOUNDER",
        status: "claimed",
        contract_sha256: null,
        harness: null,
        model: null,
        gate_status: null,
        error_code: null,
        missing_capability: null,
        artifacts_sha256: null,
      }),
    ].join("\n");

    const ctx = await setupWithEvents(events);
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();

    const first = await nextFrame(reader);
    expect(first.event).toBe("view");

    writeFileSync(
      fpath(ctx, "events.jsonl"),
      `${events}\n${JSON.stringify({
        ts: "2026-11-07T00:02:00.000Z",
        seq: 3,
        event: "submitted",
        state_version: 1,
        attempt: 1,
        duration_ms: null,
        plan_id: "p1",
        task_id: "t1",
        run_id: "run-missing-dir",
        lineage_id: null,
        role: "engineer",
        stage: "PRODUCE",
        tier: "FOUNDER",
        status: "submitted",
        contract_sha256: null,
        harness: null,
        model: null,
        gate_status: null,
        error_code: null,
        missing_capability: null,
        artifacts_sha256: null,
      })}\n`,
    );

    const second = await nextFrame(reader, 1500);
    expect(second.event).toBe("view");
    expect((JSON.parse(second.data) as { seq: number }).seq).toBe(3);

    const noError = await Promise.race([
      nextFrame(reader, 500).then((f) => f.event !== "error").catch(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 500)),
    ]);
    expect(noError).toBe(true);

    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
  });

  test("corrupt log sends error and /api/view returns 500", async () => {
    const ctx = await setupWithEvents("");
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();
    await nextFrame(reader);

    writeFileSync(fpath(ctx, "events.jsonl"), "{bad json}\n");
    const err = await nextFrame(reader);
    expect(err.event).toBe("error");
    expect((JSON.parse(err.data) as { code: string }).code).toBe("EVENT_LOG_CORRUPT");

    const view = await fetch(`${base}/api/view`);
    expect(view.status).toBe(500);
    const body = (await view.json()) as { error_code: string };
    expect(body.error_code).toBe("EVENT_LOG_CORRUPT");

    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
  });

  test("AC-6 /api/plan route returns review, null, 404, host/regex checks", async () => {
    const ctx = await setupWithEvents("");
    const planBody = "tier: HUMAN\ntasks: []\n";
    const planSha = sha256(planBody);
    const events = [
      env(1, "plan_added", { ts: "2026-11-07T00:00:00.000Z", state_version: 1, plan_id: "p-plan-reviewed", plan_sha256: planSha, plan_body: planBody, tier: "FOUNDER" }),
      env(2, "plan_reviewed", { ts: "2026-11-07T00:01:00.000Z", state_version: 2, plan_id: "p-plan-reviewed", reviewed_sha256: planSha, review_verdict: "pass", reviewer_model: "review-model", model: "review-model" }),
      env(3, "plan_added", { ts: "2026-11-07T00:02:00.000Z", state_version: 3, plan_id: "p-plan-no-review", plan_sha256: sha256("tier: HUMAN\\ntasks: []\\n#2"), plan_body: "tier: HUMAN\ntasks: []\n#2", tier: "FOUNDER" }),
    ];
    writeFileSync(fpath(ctx, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);

    const board = replay(readEvents(ctx));
    const effectiveSha = board.plans["p-plan-reviewed"]?.latest_sha256 ?? planSha;
    const reviewFile = planReviewPath(ctx, "p-plan-reviewed", effectiveSha);
    if (!reviewFile) throw new Error("missing plan review path");
    mkdirSync(dirname(reviewFile), { recursive: true });
    writeFileSync(reviewFile, JSON.stringify({ findings: [{ id: "F-1", severity: "blocker", text: "Need tests" }] }));

    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    const reviewed = await fetch(`${base}/api/plan/p-plan-reviewed`);
    expect(reviewed.status).toBe(200);
    expect(await reviewed.json()).toEqual({
      plan_id: "p-plan-reviewed",
      review: { verdict: "pass", reviewer: "review-model", findings: [{ id: "F-1", severity: "blocker", text: "Need tests" }] },
    });

    const noReview = await fetch(`${base}/api/plan/p-plan-no-review`);
    expect(noReview.status).toBe(200);
    expect(await noReview.json()).toEqual({ plan_id: "p-plan-no-review", review: null });

    expect((await fetch(`${base}/api/plan/missing-plan`)).status).toBe(404);
    expect((await fetch(`${base}/api/plan/bad/id`)).status).toBe(404);
    expect((await fetch(`${base}/api/plan/p-plan-reviewed`, { headers: { Host: "evil.example" } })).status).toBe(403);
  });

  test("host check rejects foreign host", async () => {
    const ctx = await setupWithEvents("");
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const r = await fetch(`${base}/api/view`, { headers: { Host: "evil.example" } });
    expect(r.status).toBe(403);
  });

  test("truncate emits reset", async () => {
    const ctx = await setupWithEvents(readFileSync("test/fixtures/watch/fail-loop.events.jsonl", "utf8").trim().split("\n").slice(0, 1).join("\n"));
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();
    const first = await nextFrame(reader);
    expect((JSON.parse(first.data) as { seq: number }).seq).toBe(1);

    truncateSync(fpath(ctx, "events.jsonl"), 0);
    const second = await nextFrame(reader);
    const v = JSON.parse(second.data) as { seq: number; reset: boolean };
    expect(v.seq).toBe(0);
    expect(v.reset).toBe(true);
  });

  test("port in use throws PORT_IN_USE", async () => {
    const ctx = await setupWithEvents("");
    const hold = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    try {
      expect(() => startWatch(ctx, hold.port!)).toThrow(EfkError);
      try {
        startWatch(ctx, hold.port!);
      } catch (e) {
        const err = e as EfkError;
        expect(err.code).toBe("PORT_IN_USE");
        expect(err.remediation).toContain("efk watch --port <other>");
      }
    } finally {
      hold.stop(true);
    }
  });

  test("activity frame from worker.log arrives", async () => {
    const events = readFileSync("test/fixtures/watch/fail-loop.events.jsonl", "utf8").trim().split("\n").slice(0, 4).join("\n");
    const ctx = await setupWithEvents(events);
    const runDir = fpath(ctx, "runs", "s3-fail-loop.build-a1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "worker.log"), "");
    writeFileSync(join(runDir, "pr-gates.log"), "");

    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const resp = await fetch(`${base}/api/stream`);
    const reader = resp.body!.getReader();
    await nextFrame(reader);

    writeFileSync(join(runDir, "worker.log"), '{"type":"tool_execution_start","toolName":"edit","args":{"path":"src/x.ts"}}\n');
    const frame = await nextFrame(reader, 1000);
    expect(frame.event).toBe("activity");
    const a = JSON.parse(frame.data) as { kind: string; line: string };
    expect(a.kind).toBe("tool");
    expect(a.line).toContain("edit src/x.ts");
  });

  test("/api/task returns attempts, pr and capped progress tail", async () => {
    const ctx = await setupWithEvents(
      [
        JSON.stringify({
          ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "task_queued", state_version: 1, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "task-api", run_id: null, lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "queued",
          contract_sha256: null, harness: null, model: "gpt-a", gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
        JSON.stringify({
          ts: "2026-11-07T00:00:01.000Z", seq: 2, event: "claimed", state_version: 2, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "task-api", run_id: "run-api", lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "claimed",
          contract_sha256: null, harness: null, model: "gpt-a", gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
        JSON.stringify({
          ts: "2026-11-07T00:00:03.000Z", seq: 3, event: "submitted", state_version: 3, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "task-api", run_id: "run-api", lineage_id: null, role: "engineer", stage: "VERIFY", tier: "FOUNDER", status: "submitted",
          contract_sha256: null, harness: null, model: "gpt-a", gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
        JSON.stringify({
          ts: "2026-11-07T00:00:06.000Z", seq: 4, event: "verified_fail", state_version: 4, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "task-api", run_id: "run-api", lineage_id: null, role: "reviewer", stage: "VERIFY", tier: "FOUNDER", status: "verified_fail",
          contract_sha256: null, harness: null, model: "gpt-v", gate_status: "fail", error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
      ].join("\n"),
    );

    mkdirSync(fpath(ctx, "runs", "run-api"), { recursive: true });
    mkdirSync(fpath(ctx, "artifacts", "run-api"), { recursive: true });
    writeFileSync(fpath(ctx, "runs", "run-api", "verdict.json"), JSON.stringify({ pass: false, l1: [{ id: "pr-gates", code: 1 }], l2: [{ id: "rubric-a", score: 0 }] }));
    writeFileSync(fpath(ctx, "artifacts", "run-api", "pr.json"), JSON.stringify({ number: 42, branch: "efk/x", head_sha: "0123456789abcdef0123456789abcdef01234567" }));
    const huge = `${"x".repeat(1024)}\n`.repeat(1025) + "THE_LAST_LINE\n";
    writeFileSync(fpath(ctx, "runs", "run-api", "progress.md"), huge);

    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    const task = await fetch(`${base}/api/task/task-api`);
    expect(task.status).toBe(200);
    const body = (await task.json()) as {
      attempts: Array<{ run_id: string; pass: boolean | null; l1: unknown[] | null; l2: unknown[] | null; unreadable: boolean }>;
      pr: number | null;
      progress_tail: string[];
    };
    expect(body.attempts[0]?.run_id).toBe("run-api");
    expect(body.attempts[0]?.pass).toBe(false);
    expect((body.attempts[0]?.l1 as Array<{ id: string }>)?.[0]?.id).toBe("pr-gates");
    expect(body.pr).toBe(42);
    expect(body.progress_tail.at(-1)).toBe("THE_LAST_LINE");

    writeFileSync(fpath(ctx, "runs", "run-api", "verdict.json"), "{broken");
    const broken = await fetch(`${base}/api/task/task-api`);
    const brokenBody = (await broken.json()) as { attempts: Array<{ unreadable: boolean }> };
    expect(brokenBody.attempts[0]?.unreadable).toBe(true);
  });

  test("/api/task safety checks", async () => {
    const ctx = await setupWithEvents(
      [
        JSON.stringify({
          ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "task_queued", state_version: 1, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "safe-task", run_id: null, lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "queued",
          contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
        JSON.stringify({
          ts: "2026-11-07T00:00:01.000Z", seq: 2, event: "claimed", state_version: 2, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "safe-task", run_id: "bad/run", lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "claimed",
          contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
        JSON.stringify({
          ts: "2026-11-07T00:00:02.000Z", seq: 3, event: "claimed", state_version: 3, attempt: 2, duration_ms: null,
          plan_id: "p1", task_id: "safe-task", run_id: "goodrun", lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "claimed",
          contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
      ].join("\n"),
    );

    mkdirSync(fpath(ctx, "runs", "goodrun"), { recursive: true });
    writeFileSync(fpath(ctx, "runs", "outside.json"), JSON.stringify({ pass: true, l1: [], l2: [] }));
    symlinkSync(fpath(ctx, "runs", "outside.json"), fpath(ctx, "runs", "goodrun", "verdict.json"));

    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    expect((await fetch(`${base}/api/task/..%2F..`)).status).toBe(404);
    expect((await fetch(`${base}/api/task/not-here`)).status).toBe(404);

    const ok = await fetch(`${base}/api/task/safe-task`);
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as { attempts: Array<{ run_id: string; unreadable: boolean }> };
    expect(json.attempts.map((a) => a.run_id)).toEqual(["goodrun"]);
    expect(json.attempts[0]?.unreadable).toBe(true);
  });

  test("watch routes are read-only on .factory", async () => {
    const ctx = await setupWithEvents(
      [
        JSON.stringify({
          ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "task_queued", state_version: 1, attempt: 1, duration_ms: null,
          plan_id: "p1", task_id: "readonly", run_id: null, lineage_id: null, role: "engineer", stage: "PRODUCE", tier: "FOUNDER", status: "queued",
          contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
        }),
      ].join("\n"),
    );
    mkdirSync(fpath(ctx, "runs", "readonly-run"), { recursive: true });

    const before = snapshotFactory(ctx.root);
    const srv = startWatch(ctx, 0);
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    expect((await fetch(`${base}/`)).status).toBe(200);
    expect((await fetch(`${base}/api/view`)).status).toBe(200);
    expect((await fetch(`${base}/api/task/readonly`)).status).toBe(200);

    const stream = await fetch(`${base}/api/stream`);
    const reader = stream.body!.getReader();
    await nextFrame(reader);
    await reader.cancel();

    const after = snapshotFactory(ctx.root);
    expect(after).toEqual(before);
  });

  test("stop after first stream frame leaves no ping errors", async () => {
    const ctx = await setupWithEvents("");
    const tracker = trackUnhandled();
    const srv = startWatch(ctx, 0, { pingMs: 20 });
    let stopped = false;
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const resp = await fetch(`${base}/api/stream`);
      const reader = resp.body!.getReader();
      await nextFrame(reader);

      srv.stop();
      stopped = true;
      await new Promise((resolve) => setTimeout(resolve, 100));

      const afterStop = await Promise.race([
        nextFrame(reader, 80).then(() => "frame"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 80)),
      ]).catch(() => "ended");
      expect(afterStop).not.toBe("frame");
      expect(tracker.uncaught).toHaveLength(0);
      expect(tracker.unhandled).toHaveLength(0);
    } finally {
      tracker.restore();
      if (!stopped) srv.stop();
    }
  });

  test("cancelled stream does not throw when events append", async () => {
    const ctx = await setupWithEvents("");
    const tracker = trackUnhandled();
    const srv = startWatch(ctx, 0, { pingMs: 20 });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const resp = await fetch(`${base}/api/stream`);
      const reader = resp.body!.getReader();
      await nextFrame(reader);

      await reader.cancel();

      const line = JSON.stringify({
        ts: "2026-11-07T00:00:00.000Z", seq: 1, event: "plan_added", state_version: 1, attempt: null, duration_ms: null,
        plan_id: "p3", task_id: null, run_id: null, lineage_id: null, role: null, stage: null, tier: "FOUNDER", status: null,
        contract_sha256: null, harness: null, model: null, gate_status: null, error_code: null, missing_capability: null, artifacts_sha256: null,
      });
      appendFileSync(fpath(ctx, "events.jsonl"), `${line}\n`);

      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(tracker.uncaught).toHaveLength(0);
      expect(tracker.unhandled).toHaveLength(0);
    } finally {
      tracker.restore();
      srv.stop();
    }
  });
});
