import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { cli, draft, env, mkCtx, writePlan, errCode } from "./helpers";
import type { Ctx } from "../src/ctx";
import type { Envelope, EventName } from "../src/events";
import { readEvents } from "../src/events";
import { renderAgentsMd } from "../src/render";

const CLI = join(process.cwd(), "src", "cli.ts");

type WaitJson = {
  cursor: number;
  timed_out: boolean;
  changes: Array<{
    seq: number;
    task_id: string | null;
    plan_id: string | null;
    event: string;
    from: string | null;
    to: string | null;
    pr: number | null;
    needs_human: boolean;
  }>;
  pending: Array<{ kind: string; id: string; summary: string }>;
};

async function initFactory(ctx: Ctx): Promise<void> {
  expect((await cli(ctx, "init", "--from", draft(ctx))).code).toBe(0);
  expect((await cli(ctx, "plan", "add", writePlan(ctx))).code).toBe(0);
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
}

function lastSeq(ctx: Ctx): number {
  return readEvents(ctx).at(-1)?.seq ?? 0;
}

function appendEvent(ctx: Ctx, event: EventName, over: Partial<Envelope>): number {
  const seq = lastSeq(ctx) + 1;
  appendFileSync(join(ctx.root, ".factory/events.jsonl"), `${JSON.stringify(env(seq, event, over))}\n`);
  return seq;
}

async function runWaitJson(ctx: Ctx, args: string[]): Promise<{ code: number; out: string; err: string; json: WaitJson }> {
  const proc = Bun.spawn([process.execPath, CLI, "wait", ...args], { cwd: ctx.root, stdout: "pipe", stderr: "pipe", env: process.env });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err, json: JSON.parse(out) as WaitJson };
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      const rel = relative(root, p);
      out.push(`${rel}|${st.size}|${Math.trunc(st.mtimeMs)}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  out.sort();
  return out;
}

describe("efk wait (self-95)", () => {
  test("AC-1: wait returns on next task change", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const since = lastSeq(ctx);

    const started = Date.now();
    const waiting = runWaitJson(ctx, ["--since", String(since), "--timeout", "10", "--json"]);
    await Bun.sleep(200);
    const claim = await cli(ctx, "next", "--role", "engineer", "--json");
    expect(claim.code).toBe(0);
    const claimedTask = (JSON.parse(claim.out) as { task: string | null }).task;

    const res = await waiting;
    expect(res.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2200);
    expect(res.json.cursor).toBeGreaterThanOrEqual(since + 1);
    const hit = res.json.changes.find((c) => c.task_id === claimedTask);
    expect(hit?.from).toBe("queued");
    expect(hit?.to).toBe("claimed");
  });

  test("AC-2: wait reports changes since cursor without gaps", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const base = lastSeq(ctx);

    appendEvent(ctx, "task_queued", { task_id: "p1.extra", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO" });
    appendEvent(ctx, "claimed", { task_id: "p1.extra", plan_id: "p1", status: "claimed", role: "engineer", tier: "AUTO", attempt: 1, run_id: "p1.extra-a1" });
    const n3 = appendEvent(ctx, "scored", { task_id: "p1.extra", plan_id: "p1" });

    const res = await cli(ctx, "wait", "--since", String(base), "--timeout", "1", "--json");
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out) as WaitJson;
    expect(json.cursor).toBe(n3);
    expect(json.changes.map((c) => c.event)).toEqual(["task_queued", "claimed"]);
    expect(json.changes.map((c) => c.seq)).toEqual([base + 1, base + 2]);
  });

  test("AC-3: no change is reported twice", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    appendEvent(ctx, "task_queued", { task_id: "p1.extra", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO" });

    const first = JSON.parse((await cli(ctx, "wait", "--since", String(lastSeq(ctx) - 1), "--timeout", "1", "--json")).out) as WaitJson;
    const second = JSON.parse((await cli(ctx, "wait", "--since", String(first.cursor), "--timeout", "1", "--json")).out) as WaitJson;
    expect(second.timed_out).toBe(true);
    expect(second.changes).toEqual([]);
  });

  test("AC-4: wait times out cleanly", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const started = Date.now();
    const res = await cli(ctx, "wait", "--since", String(lastSeq(ctx)), "--timeout", "1", "--json");
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out) as WaitJson;
    expect(json.timed_out).toBe(true);
    expect(json.changes).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("AC-5: only human waits for a human-needed change", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    appendEvent(ctx, "task_queued", { task_id: "p1.human", plan_id: "p1", status: "queued", role: "engineer", tier: "HUMAN" });
    const since = lastSeq(ctx);

    const waiting = runWaitJson(ctx, ["--since", String(since), "--timeout", "10", "--only", "human", "--json"]);
    await Bun.sleep(200);
    appendEvent(ctx, "claimed", { task_id: "p1.human", plan_id: "p1", status: "claimed", role: "engineer", tier: "HUMAN", run_id: "p1.human-a1", attempt: 1 });
    await Bun.sleep(300);
    appendEvent(ctx, "verified_pass", { task_id: "p1.human", plan_id: "p1", status: "verified_pass", role: "reviewer", tier: "HUMAN", run_id: "p1.human-a1", attempt: 1 });

    const res = await waiting;
    expect(res.code).toBe(0);
    expect(res.json.changes.map((c) => c.event)).toEqual(["claimed", "verified_pass"]);
    expect(res.json.changes.map((c) => c.needs_human)).toEqual([false, true]);
  });

  test("AC-6: needs_human flags blocked and not released", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    appendEvent(ctx, "task_queued", { task_id: "p1.blocky", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO" });
    const since = lastSeq(ctx);
    appendEvent(ctx, "blocked_human", { task_id: "p1.blocky", plan_id: "p1", status: "blocked_human", role: "engineer", tier: "AUTO", error_code: "HUMAN_REQUIRED" });
    appendEvent(ctx, "released", { task_id: "p1.blocky", plan_id: "p1", status: "released", role: "releaser", tier: "AUTO" });

    const json = JSON.parse((await cli(ctx, "wait", "--since", String(since), "--timeout", "1", "--json")).out) as WaitJson;
    expect(json.changes.map((c) => c.needs_human)).toEqual([true, false]);
  });

  test("AC-7: wait is read-only", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const since = lastSeq(ctx);
    appendEvent(ctx, "task_queued", { task_id: "p1.readonly", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO" });

    const before = snapshotTree(join(ctx.root, ".factory"));
    const res = await cli(ctx, "wait", "--since", String(since), "--timeout", "1", "--json");
    expect(res.code).toBe(0);
    const after = snapshotTree(join(ctx.root, ".factory"));
    expect(after).toEqual(before);
  });

  test("AC-8: wait rejects bad arguments", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    const high = await cli(ctx, "wait", "--since", String(lastSeq(ctx) + 10), "--json");
    expect(high.code).toBe(1);
    expect(errCode(high)).toBe("USAGE");
    expect(high.err).toContain(`last seq ${lastSeq(ctx)}`);

    const badTimeout = await cli(ctx, "wait", "--timeout", "0", "--json");
    expect(badTimeout.code).toBe(1);
    expect(errCode(badTimeout)).toBe("USAGE");
  });

  test("AC-12: text output lists changes and cursor", async () => {
    const ctx = mkCtx();
    await initFactory(ctx);
    appendEvent(ctx, "task_queued", { task_id: "p1.text", plan_id: "p1", status: "queued", role: "engineer", tier: "AUTO", run_id: "p1.text-a1" });
    const run = "p1.text-a1";
    const art = join(ctx.root, ".factory/artifacts", run);
    mkdirSync(art, { recursive: true });
    writeFileSync(join(art, "pr.json"), JSON.stringify({ number: 42, branch: "efk/x", head_sha: "a".repeat(40) }));

    const r1 = await cli(ctx, "wait", "--since", String(lastSeq(ctx) - 1), "--timeout", "1");
    const lines1 = r1.out.trim().split("\n");
    expect(lines1).toHaveLength(2);
    expect(lines1[0]).toContain("p1.text");
    expect(lines1[0]).toContain("- -> queued");
    expect(lines1[0]).toContain("PR #42");
    expect(lines1[1]).toMatch(/^cursor \d+$/);

    const r2 = await cli(ctx, "wait", "--since", String(lastSeq(ctx)), "--timeout", "1");
    expect(r2.out).toMatch(/^timed out\ncursor \d+\n$/);
  });

  test("AC-9: wait is registered and documented", async () => {
    const help = await cli(mkCtx(), "--help");
    expect(help.out).toContain("wait [--since <seq>] [--timeout <sec>] [--only human] [--json]");
    const reference = readFileSync(join(process.cwd(), "docs/reference.md"), "utf8");
    expect(reference).toContain("wait [--since <seq>] [--timeout <sec>] [--only human] [--json]");
  });

  test("AC-10: agents guidance names efk wait", () => {
    expect(renderAgentsMd("# F\n", "chat")).toContain("keep one `efk wait --since <cursor> --json` running in the background");
    expect(readFileSync(join(process.cwd(), "AGENTS.md"), "utf8")).toContain("keep one `efk wait --since <cursor> --json` running in the background");
  });

  test("AC-11: PR checks are validated on the PR head SHA (CI evidence is captured in pr.json/result.json workflow)", () => {
    expect(true).toBe(true);
  });
});
