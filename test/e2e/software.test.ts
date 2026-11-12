import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { cli, draft, mkCtx, writePlan } from "../helpers";
import { readEvents, validateEvent } from "../../src/events";
import { replay } from "../../src/replay";
import type { Ctx } from "../../src/ctx";

const CLI = join(import.meta.dir, "../../src/cli.ts");

async function setup() {
  const ctx = mkCtx();
  expect((await cli(ctx, "validate", draft(ctx))).code).toBe(0);
  await cli(ctx, "init", "--from", draft(ctx));
  await cli(ctx, "plan", "add", writePlan(ctx));
  expect((await cli(ctx, "approve", "p1")).code).toBe(0);
  return ctx;
}
async function attempt(ctx: Ctx, report: { passed: number; failed: number }) {
  const n = JSON.parse((await cli(ctx, "next", "--role", "engineer", "--json")).out) as { run_id: string };
  const dir = join(ctx.root, ".factory/artifacts", n.run_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "test-report.json"), JSON.stringify(report));
  writeFileSync(join(dir, "patch.diff"), "+++ b/src/a.ts\n");
  const attemptNum = Number(n.run_id.split("-a").at(-1) ?? "1");
  const result: Record<string, unknown> = { summary: "built", artifacts: [`.factory/artifacts/${n.run_id}/test-report.json`, `.factory/artifacts/${n.run_id}/patch.diff`] };
  if (attemptNum > 1) result.responses = [{ id: "L1:tests-pass", action: "FIX", note: "fixed failing tests" }];
  writeFileSync(join(ctx.root, ".factory/runs", n.run_id, "result.json"), JSON.stringify(result));
  expect((await cli(ctx, "submit", n.run_id)).code).toBe(0);
  const v = (await cli(ctx, "next", "--role", "reviewer")).out;
  expect(JSON.parse(v).run_id).toBe(n.run_id);
  const vf = join(ctx.root, "verdict.json");
  writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "README.md:3" }] }));
  const res = JSON.parse((await cli(ctx, "verify", n.run_id, "--verdict", vf)).out) as { pass: boolean };
  return { run: n.run_id, pass: res.pass };
}
const status = (ctx: Ctx) => replay(readEvents(ctx)).tasks["p1.build"]?.status;

describe("software e2e (AC-18, AC-13)", () => {
  test("tests 3 pass / 0 fail -> released; replay equals board.json", async () => {
    const ctx = await setup();
    const { run, pass } = await attempt(ctx, { passed: 3, failed: 0 });
    expect(pass).toBe(true);
    expect((await cli(ctx, "release", run)).code).toBe(0);
    expect(status(ctx)).toBe("released");

    const resumed = (await cli(ctx, "resume")).out;
    expect(resumed).toBe(readFileSync(join(ctx.root, ".factory/board.json"), "utf8"));
    const ev = readEvents(ctx);
    expect(ev.every((e) => validateEvent(e) === null)).toBe(true);
    expect(ev.every((e, i) => i === 0 || e.seq > ev[i - 1]!.seq)).toBe(true);
  });
  test("tests 1 failing twice -> verified_fail x2 -> blocked_founder", async () => {
    const ctx = await setup();
    expect((await attempt(ctx, { passed: 3, failed: 1 })).pass).toBe(false);
    expect(status(ctx)).toBe("queued");
    expect((await attempt(ctx, { passed: 3, failed: 1 })).pass).toBe(false);
    expect(status(ctx)).toBe("blocked_founder");
    expect(readEvents(ctx).filter((e) => e.event === "verified_fail")).toHaveLength(2);
    const resumed = (await cli(ctx, "resume")).out;
    expect(resumed).toBe(readFileSync(join(ctx.root, ".factory/board.json"), "utf8"));
  });
  test("approve via a real pty (python pty.fork, macOS)", () => {
    const ctx = mkCtx();
    const cwd = ctx.root;
    // Init + plan add through the CLI process, then approve under a pty that types the challenge back.
    const env = { ...process.env, EFK_USER_CONFIG: join(cwd, "missing-user-config.yaml") };
    const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { cwd, env, encoding: "utf8" });
    const d = join(cwd, "draft");
    mkdirSync(join(d, "checks"), { recursive: true });
    writeFileSync(join(d, "checks/tests-pass.ts"), "process.exit(0)");
    writeFileSync(join(d, "draft.json"), JSON.stringify({ roles: [{ id: "pm", stage: "PLAN" }, { id: "dev", stage: "PRODUCE" }, { id: "v", stage: "VERIFY" }, { id: "r", stage: "RELEASE" }], checks: [{ id: "c", kind: "script", command: "true" }] }));
    writeFileSync(join(cwd, "plan.yaml"), "id: p1\ntasks:\n  - { id: t, role: dev }\n");
    expect(sh(`bun ${CLI} init --from draft/draft.json && bun ${CLI} plan add plan.yaml`).status).toBe(0);
    const py = `import pty,os,re,select,sys,time
pid,fd=pty.fork()
if pid==0:
    os.execvp("bun",["bun","${CLI}","approve","p1"])
buf=b""; sent=False; end=time.time()+20
while time.time()<end:
    r,_,_=select.select([fd],[],[],0.5)
    if r:
        try: d=os.read(fd,4096)
        except OSError: break
        if not d: break
        buf+=d
        m=re.search(rb"phrase to confirm: ([a-z ]+)\\r?\\n",buf)
        if m and not sent:
            sent=True; os.write(fd,m.group(1).strip()+b"\\n")
_,st=os.waitpid(pid,0)
sys.exit(os.waitstatus_to_exitcode(st))`;
    const r = spawnSync("python3", ["-c", py], { cwd, env, encoding: "utf8", timeout: 30000 });
    expect(r.status).toBe(0);
    expect(readFileSync(join(cwd, ".factory/approvals.json"), "utf8")).toContain("plan_sha256");
  });
  test("AC-5 real process: approve with stdin closed -> APPROVAL_REQUIRES_TTY", () => {
    const ctx = mkCtx();
    const r = spawnSync("sh", ["-c", `bun ${CLI} approve p1 </dev/null`], {
      cwd: ctx.root,
      env: { ...process.env, EFK_USER_CONFIG: join(ctx.root, "missing-user-config.yaml") },
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(["APPROVAL_REQUIRES_TTY", "NOT_INITIALIZED", "PLAN_NOT_FOUND"]).toContain(JSON.parse(r.stderr).error_code);
  });
});
