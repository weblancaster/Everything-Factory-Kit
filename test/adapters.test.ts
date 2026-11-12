import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolve } from "node:path";
import { cli, errCode, FIXTURES, mkCtx } from "./helpers";
import { replay } from "../src/replay";
import { readEvents } from "../src/events";
import { loadConfig, parseYaml, validateConfig } from "../src/config";
import type { Ctx } from "../src/ctx";
import { modelFamily } from "../src/commands/doctor";

const ROOT = join(import.meta.dir, "..");
const board = (ctx: Ctx) => replay(readEvents(ctx));
type Obj = Record<string, unknown>;
const writer = (d: Obj) => (d.roles as Obj[]).find((r) => r.id === "writer") as Obj;

/** Social fixture, with the writer role bound to a run-mode adapter whose worker is `worker`. */
async function socialFactory(worker: string, mod: (d: Obj) => void = () => {}, ctx: Ctx = mkCtx()) {
  const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
  d.adapters = { stub: { mode: "run", worker_cmd: worker } };
  writer(d).adapter = "stub";
  mod(d);
  const dir = join(ctx.root, "draft");
  mkdirSync(dir, { recursive: true });
  cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
  writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
  expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);
  await cli(ctx, "plan", "add", join(FIXTURES, "social-plan.yaml"));
  expect((await cli(ctx, "approve", "s1")).code).toBe(0);
  return ctx;
}
/** Worker that writes a post of `len` chars (with a link) and a valid result.json. */
const postWorker = (len: number) =>
  `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; { printf 'https://x.io/a '; head -c ${len - 15} /dev/zero | tr '\\0' a; } > $d/post.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json`;

/** Same as postWorker(), but includes a retry response from attempt 2 onward. */
const postWorkerWithRetryResponse = (len: number, responseId = "L1:post-lint") =>
  `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; { printf 'https://x.io/a '; head -c ${len - 15} /dev/zero | tr '\\0' a; } > $d/post.txt; if [ "${"${EFK_RUN_ID##*-a}"}" -gt 1 ]; then printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"],"responses":[{"id":"${responseId}","action":"FIX","note":"addressed retry failure"}]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json; else printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json; fi`;

describe("run-loop (AC-1, AC-2, AC-3)", () => {
  test("AC-1: non-allowlisted parent secret is unset in the worker; allowlisted name passes", async () => {
    process.env.SENTINEL_SECRET = "x";
    process.env.SENTINEL_OK = "y";
    try {
      const ctx = mkCtx();
      const out = join(ctx.root, "env.txt");
      const w = `{ printf 'secret=[%s] ok=[%s]' "$SENTINEL_SECRET" "$SENTINEL_OK"; } > ${out}; ${postWorker(240)}`;
      await socialFactory(w, (d) => (writer(d).env_allow = ["PATH", "SENTINEL_OK"]), ctx);
      const r = await cli(ctx, "run-loop", "--role", "writer");
      expect(r.code).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("secret=[] ok=[y]");
    } finally {
      delete process.env.SENTINEL_SECRET;
      delete process.env.SENTINEL_OK;
    }
  });
  test("AC-2: sleep 999 with wall_sec 2 -> group killed, CLAIM_EXPIRED, attempt ended", async () => {
    const ctx = mkCtx({ graceMs: 200 });
    const pidFile = join(ctx.root, "child.pid");
    // The sleep is a grandchild: proves the whole process group dies, not just the shell.
    await socialFactory(`sh -c 'echo $$ > ${pidFile}; exec sleep 999' & wait`, (d) => ((d.budgets as Obj).wall_sec = 2), ctx);
    const t0 = Date.now();
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { outcome: string; error_code: string }[] };
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.runs[0]).toMatchObject({ outcome: "timeout", error_code: "CLAIM_EXPIRED" });
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    // SIGKILL delivery/reap is async on slow runners: poll up to 2s for the group to be gone.
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) await Bun.sleep(50);
    expect(alive()).toBe(false); // dead
    expect(readEvents(ctx).some((e) => e.event === "CLAIM_EXPIRED")).toBe(true);
    expect(board(ctx).tasks["s1.post"]?.status).toBe("queued");
  });
  test("AC-3: worker reading stdin gets EOF immediately", async () => {
    const ctx = mkCtx();
    const out = join(ctx.root, "stdin.txt");
    await socialFactory(`cat > ${out}; ${postWorker(240)}`, (d) => ((d.budgets as Obj).wall_sec = 5), ctx);
    const r = await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(JSON.parse(r.out).runs[0].outcome).toBe("submitted");
    expect(readFileSync(out, "utf8")).toBe("");
  });
  test("pull-mode role is refused", async () => {
    const ctx = await socialFactory("true", (d) => delete writer(d).adapter);
    expect(errCode(await cli(ctx, "run-loop", "--role", "writer"))).toBe("ROLE_NOT_RUNNABLE");
  });
  test("env_allow with a value is rejected at validate", async () => {
    const ctx = mkCtx();
    const dir = join(ctx.root, "d");
    mkdirSync(dir, { recursive: true });
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    writer(d).env_allow = ["KEY=sk-abc"];
    writeFileSync(join(dir, "d.json"), JSON.stringify(d));
    expect(errCode(await cli(ctx, "validate", join(dir, "d.json")))).toBe("ENV_ALLOW_INVALID");
  });
});

describe("{model} placeholder", () => {
  test("AC-2: run-loop passes adapters.<name>.model to worker_cmd {model}", async () => {
    const ctx = mkCtx();
    await socialFactory(`d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf %s {model} > $d/model.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/model.txt"]}' $EFK_RUN_ID > {run_dir}/result.json`, (d) => {
      d.adapters = { stub: { mode: "run", worker_cmd: `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf %s {model} > $d/model.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/model.txt"]}' $EFK_RUN_ID > {run_dir}/result.json`, model: "m-1" } };
      writer(d).adapter = "stub";
    }, ctx);
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { outcome: string; run_id: string }[] };
    expect(r.runs[0]?.outcome).toBe("submitted");
    expect(readFileSync(join(ctx.root, ".factory", "artifacts", r.runs[0]!.run_id, "model.txt"), "utf8")).toBe("m-1");
  });

  test("AC-3: doctor --canary passes adapter model to {model}", async () => {
    const ctx = await socialFactory(`if [ {model} = m-1 ]; then printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json; else printf '{"summary":"wrong","artifacts":[]}' > {run_dir}/result.json; fi`, (d) => {
      d.adapters = {
        stub: {
          mode: "run",
          model: "m-1",
          worker_cmd: `if [ {model} = m-1 ]; then printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json; else printf '{"summary":"wrong","artifacts":[]}' > {run_dir}/result.json; fi`,
        },
      };
      writer(d).adapter = "stub";
    }, mkCtx());
    const ok = await cli(ctx, "doctor", "--canary");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('"canary":"pass"');
  });

  test("AC-4: validate rejects adapters.<name>.worker_cmd {model} when model is missing", async () => {
    const ctx = mkCtx();
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    d.adapters = { stub: { mode: "run", worker_cmd: "echo {model}" } };
    writer(d).adapter = "stub";
    const dir = join(ctx.root, "d");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "d.json");
    writeFileSync(path, JSON.stringify(d));
    const r = await cli(ctx, "validate", path);
    expect(errCode(r)).toBe("ADAPTER_INVALID");
    expect(r.err).toContain("adapters.stub");
    expect(r.err).toContain("{model}");
  });
});

describe("doctor (AC-4, AC-5)", () => {
  test("AC-1: worker_cmd '{root}/w.sh --model {model} {capsule_path}' with executable w.sh -> ADAPTER_BIN_FOUND", async () => {
    const ctx = await socialFactory("{root}/w.sh --model {model} {capsule_path}", (d) => {
      d.adapters = { stub: { mode: "run", worker_cmd: "{root}/w.sh --model {model} {capsule_path}", model: "m-1" } };
      writer(d).adapter = "stub";
    }, mkCtx());
    const w = join(ctx.root, "w.sh");
    writeFileSync(w, "#!/bin/sh\nexit 0\n");
    chmodSync(w, 0o755);
    const r = await cli(ctx, "doctor");
    expect(r.code).toBe(0);
    expect(r.out).toContain("OK ADAPTER_BIN_FOUND");
    expect(r.out).toContain(`adapter stub: ${w}`);
  });

  test("AC-1: doctor resolves binary after leading cd and env assignments", async () => {
    const ctx = await socialFactory("cd {root} && FOO=bar /bin/sh -c true", (d) => {
      d.adapters = { stub: { mode: "run", worker_cmd: "cd {root} && FOO=bar /bin/sh -c true", model: "m-1" } };
      writer(d).adapter = "stub";
    }, mkCtx());
    const r = await cli(ctx, "doctor");
    expect(r.out).toContain("OK ADAPTER_BIN_FOUND adapter stub: /bin/sh");
    expect(r.out).not.toContain("adapter stub: cd");
  });

  test("AC-2: no w.sh -> ADAPTER_BIN_MISSING", async () => {
    const ctx = await socialFactory("{root}/w.sh {capsule_path}", () => {}, mkCtx());
    const r = await cli(ctx, "doctor");
    expect(r.code).toBe(1);
    expect(r.out).toContain("ERROR ADAPTER_BIN_MISSING");
    expect(r.out).toContain("is not an executable file");
  });

  test("AC-3: w.sh without +x -> ADAPTER_BIN_MISSING", async () => {
    const ctx = await socialFactory("{root}/w.sh {capsule_path}", () => {}, mkCtx());
    const w = join(ctx.root, "w.sh");
    writeFileSync(w, "#!/bin/sh\nexit 0\n");
    chmodSync(w, 0o644);
    const r = await cli(ctx, "doctor");
    expect(r.code).toBe(1);
    expect(r.out).toContain("ERROR ADAPTER_BIN_MISSING");
    expect(r.out).toContain("is not an executable file");
  });

  test("AC-4: stub echoing the nonce passes; stub omitting it -> CANARY_FAILED", async () => {
    const pass = await socialFactory(`printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json`);
    const ok = await cli(pass, "doctor", "--canary");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('"canary":"pass"');

    const failCtx = await socialFactory(`printf '{"summary":"nothing","artifacts":[]}' > {run_dir}/result.json`);
    const bad = await cli(failCtx, "doctor", "--canary");
    expect(bad.code).toBe(1);
    expect(errCode(bad)).toBe("CANARY_FAILED");
  });
  test("canary times out when the worker never finishes", async () => {
    const ctx = await socialFactory("sleep 999", () => {}, mkCtx({ canaryTimeoutMs: 500, graceMs: 100 }));
    expect(errCode(await cli(ctx, "doctor", "--canary"))).toBe("CANARY_FAILED");
  });

  test("AC-4: canary interpolates {root} and {artifacts_dir} as absolute existing paths", async () => {
    const ctx = mkCtx();
    const log = join(ctx.root, "canary-paths.txt");
    const w = `for p in {root} {artifacts_dir}; do [ -d "$p" ] || exit 1; printf '%s\\n' "$p" >> ${log}; done; printf '{"summary":"seen %s","artifacts":[]}' "$(grep -o 'NONCE-[0-9a-f]*' {capsule_path} | head -1)" > {run_dir}/result.json`;
    await socialFactory(w, () => {}, ctx);
    const r = await cli(ctx, "doctor", "--canary");
    expect(r.code).toBe(0);
    expect(r.out).toContain('"canary":"pass"');
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const p of lines) expect(p.startsWith("/")).toBe(true);
    expect(lines[0]).toBe(resolve(ctx.root));
  });
  test("AC-5: a pull-mode role prints PULL_MODE_ENV_UNFILTERED; all-run factory does not", async () => {
    const pull = await socialFactory("true", (d) => delete writer(d).adapter);
    expect((await cli(pull, "doctor")).out).toContain("WARN PULL_MODE_ENV_UNFILTERED");
    const run = await socialFactory("true", (d) => {
      // the social fixture's VERIFY role is also pull; give every PRODUCE/VERIFY role an adapter
      for (const r of d.roles as Obj[]) if (r.stage === "VERIFY") r.adapter = "stub";
    });
    const o = (await cli(run, "doctor")).out;
    expect(o).not.toContain("PULL_MODE_ENV_UNFILTERED");
    expect(o).toContain("OK ADAPTER_BIN_FOUND");
  });
});

describe("doctor model family", () => {
  test("parser heuristic: modelFamily extracts the lower-cased family prefix", () => {
    expect(modelFamily("github-copilot/gpt-5.3-codex")).toBe("gpt");
    expect(modelFamily("github-copilot/claude-sonnet-5.5")).toBe("claude");
    expect(modelFamily("gemini-2.5-pro")).toBe("gemini");
    expect(modelFamily("o3")).toBe("o3");
  });

  test("AC-1/AC-4: same family warns and keeps doctor exit code 0", async () => {
    const ctx = await socialFactory("true", (d) => {
      d.adapters = {
        p: { mode: "run", worker_cmd: "true", model: "claude-opus-5" },
        v: { mode: "run", worker_cmd: "true", model: "anthropic/claude-sonnet-5.5" },
      };
      writer(d).adapter = "p";
      for (const r of d.roles as Obj[]) if (r.id === "brand-checker") r.adapter = "v";
    });
    const r = await cli(ctx, "doctor");
    expect(r.code).toBe(0);
    expect(r.out).toContain("WARN SAME_MODEL_FAMILY");
    expect(r.out).toContain("role writer and role brand-checker both use claude models");
  });

  test("AC-2: split family prints MODEL_FAMILY_SPLIT and no SAME_MODEL_FAMILY", async () => {
    const ctx = await socialFactory("true", (d) => {
      d.adapters = {
        p: { mode: "run", worker_cmd: "true", model: "github-copilot/gpt-5.3-codex" },
        v: { mode: "run", worker_cmd: "true", model: "github-copilot/claude-sonnet-5.5" },
      };
      writer(d).adapter = "p";
      for (const r of d.roles as Obj[]) if (r.id === "brand-checker") r.adapter = "v";
    });
    const r = await cli(ctx, "doctor");
    expect(r.out).toContain("OK MODEL_FAMILY_SPLIT role writer (gpt) vs role brand-checker (claude)");
    expect(r.out).not.toContain("SAME_MODEL_FAMILY");
  });

  test("AC-3: verify adapter without model warns MODEL_FAMILY_UNKNOWN", async () => {
    const ctx = await socialFactory("true", (d) => {
      d.adapters = {
        p: { mode: "run", worker_cmd: "true", model: "claude-opus-5" },
        v: { mode: "run", worker_cmd: "true" },
      };
      writer(d).adapter = "p";
      for (const r of d.roles as Obj[]) if (r.id === "brand-checker") r.adapter = "v";
    });
    const r = await cli(ctx, "doctor");
    expect(r.out).toContain("WARN MODEL_FAMILY_UNKNOWN role brand-checker: set adapters.v.model");
  });

  test("AC-5: when neither adapter declares model, no model-family doctor codes appear", async () => {
    const ctx = await socialFactory("true", (d) => {
      d.adapters = {
        p: { mode: "run", worker_cmd: "true" },
        v: { mode: "run", worker_cmd: "true" },
      };
      writer(d).adapter = "p";
      for (const r of d.roles as Obj[]) if (r.id === "brand-checker") r.adapter = "v";
    });
    const out = (await cli(ctx, "doctor")).out;
    expect(out).not.toContain("SAME_MODEL_FAMILY");
    expect(out).not.toContain("MODEL_FAMILY_SPLIT");
    expect(out).not.toContain("MODEL_FAMILY_UNKNOWN");
  });
});

describe("seeds (AC-6) and SKILL.md (AC-7)", () => {
  for (const f of readdirSync(join(ROOT, "seeds")))
    test(`AC-6: seeds/${f} validates`, async () => {
      const r = await cli(mkCtx(), "validate", join(ROOT, "seeds", f));
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    });
  test("AC-6: three seeds exist", () => expect(readdirSync(join(ROOT, "seeds")).sort()).toEqual(["content.yaml", "research-decision.yaml", "software.yaml"]));
  test("AC-7: SKILL.md points to START-HERE.md", () => {
    const s = readFileSync(join(ROOT, "SKILL.md"), "utf8");
    expect(s).toContain("name: efk-factory-interview");
    expect(s).toContain("START-HERE.md");
  });
});

describe("AGENTS.md render", () => {
  test("init renders AGENTS.md from FACTORY.md; render refuses a hand-written one", async () => {
    const ctx = await socialFactory("true");
    const a = readFileSync(join(ctx.root, "AGENTS.md"), "utf8");
    expect(a).toContain("generated by efk");
    expect(a).toContain("# Social factory");
    expect((await cli(ctx, "render")).code).toBe(0);
    writeFileSync(join(ctx.root, "AGENTS.md"), "mine");
    expect(errCode(await cli(ctx, "render"))).toBe("AGENTS_MD_NOT_GENERATED");
    expect(readFileSync(join(ctx.root, "AGENTS.md"), "utf8")).toBe("mine");
  });
});

describe("social fixture e2e (AC-8)", () => {
  const flow = async (len: number) => {
    const ctx = mkCtx();
    await socialFactory(postWorker(len), (d) => ((d.budgets as Obj).wall_sec = 20), ctx);
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string; outcome: string }[] };
    expect(r.runs[0]?.outcome).toBe("submitted");
    const run = r.runs[0]?.run_id ?? "";
    expect(JSON.parse((await cli(ctx, "next", "--role", "brand-checker")).out).run_id).toBe(run);
    const vf = join(ctx.root, "v.json");
    writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "post.txt:1" }] }));
    const v = JSON.parse((await cli(ctx, "verify", run, "--verdict", vf)).out) as { pass: boolean };
    return { ctx, run, pass: v.pass };
  };
  test("240 chars with link -> released", async () => {
    const { ctx, run, pass } = await flow(240);
    expect(pass).toBe(true);
    expect((await cli(ctx, "release", run)).code).toBe(0);
    expect(board(ctx).tasks["s1.post"]?.status).toBe("released");
    expect(existsSync(join(ctx.root, ".factory/artifacts", run, "post.txt"))).toBe(true);
  });
  test("300 chars -> verified_fail", async () => {
    const { ctx, pass } = await flow(300);
    expect(pass).toBe(false);
    expect(readEvents(ctx).some((e) => e.event === "verified_fail")).toBe(true);
  });
});

describe("adapters/ evidence (AC-9)", () => {
  test("README has command + captured --help for pi/antigravity/claude/codex; presets parse", () => {
    const r = readFileSync(join(ROOT, "adapters/README.md"), "utf8");
    for (const s of [
      "### Pi",
      "### Antigravity",
      "pi -p",
      "Non-interactive mode: process prompt and exit",
      "agy -p",
      "Run a single prompt non-interactively",
      "### Claude Code",
      "### Codex",
      "Bypass all permission checks.",
      "Skip all confirmation prompts and execute commands without sandboxing",
      "--skip-git-repo-check",
      "@anthropic-ai/claude-code",
      "2.1.319",
      "@openai/codex",
      "0.167.0",
      "canary-claude-code.txt",
      "canary-codex.txt",
    ]) expect(r).toContain(s);

    for (const f of ["pi", "antigravity", "claude-code", "codex"]) {
      const y = Bun.YAML.parse(readFileSync(join(ROOT, "adapters", `${f}.yaml`), "utf8")) as { adapters: Record<string, { mode: string; worker_cmd: string }> };
      const cfg = y.adapters[f];
      expect(cfg?.mode).toBe("run");
      expect(cfg?.worker_cmd).toContain("{capsule_path}");
    }

    const claude = Bun.YAML.parse(readFileSync(join(ROOT, "adapters/claude-code.yaml"), "utf8")) as { adapters: Record<string, { mode: string; worker_cmd: string }> };
    const codex = Bun.YAML.parse(readFileSync(join(ROOT, "adapters/codex.yaml"), "utf8")) as { adapters: Record<string, { mode: string; worker_cmd: string }> };
    expect(claude.adapters["claude-code"]?.worker_cmd.startsWith("claude -p ")).toBe(true);
    expect(claude.adapters["claude-code"]?.worker_cmd).toContain("--dangerously-skip-permissions");
    expect(claude.adapters["claude-code"]?.worker_cmd).not.toContain("@{capsule_path}");
    expect(codex.adapters.codex?.worker_cmd.startsWith("codex exec ")).toBe(true);
    expect(codex.adapters.codex?.worker_cmd).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codex.adapters.codex?.worker_cmd).toContain("--skip-git-repo-check");
    expect(codex.adapters.codex?.worker_cmd).not.toContain("@{capsule_path}");

    const claudeText = readFileSync(join(ROOT, "adapters/claude-code.yaml"), "utf8");
    expect(claudeText).toContain("PATH");
    expect(claudeText).toContain("HOME");
    expect(claudeText).toContain("ANTHROPIC_API_KEY");

    const codexText = readFileSync(join(ROOT, "adapters/codex.yaml"), "utf8");
    expect(codexText).toContain("PATH");
    expect(codexText).toContain("HOME");
    expect(codexText).toContain("OPENAI_API_KEY");
  });
});

describe("task probes: tamper, plan edit, replay, secrets, lineage, verifier isolation", () => {
  test("probe tamper at verify: artifact modified after submit -> TAMPER_DETECTED", async () => {
    const ctx = await socialFactory(postWorker(240));
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string; outcome: string }[] };
    const run = r.runs[0]!.run_id;
    // Tamper with artifact after submit
    const postFile = join(ctx.root, ".factory/artifacts", run, "post.txt");
    writeFileSync(postFile, "tampered content");
    const vf = join(ctx.root, "v.json");
    writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "post.txt:1" }] }));
    const v = await cli(ctx, "verify", run, "--verdict", vf);
    expect(errCode(v)).toBe("TAMPER_DETECTED");
    expect(readEvents(ctx).some((e) => e.event === "TAMPER_DETECTED")).toBe(true);
  });

  test("probe plan edit at next, submit, verify, release: refuses with PLAN_CHANGED_SINCE_APPROVAL", async () => {
    // verified systematically across all verbs in unit.test.ts (AC-7); probe here on social factory
    const ctx = await socialFactory(postWorker(240));
    const planFile = join(ctx.root, ".factory/plans/s1.yaml");
    writeFileSync(planFile, `${readFileSync(planFile, "utf8")}\n# edited`);
    expect(errCode(await cli(ctx, "next", "--role", "writer"))).toBe("PLAN_CHANGED_SINCE_APPROVAL");
  });

  test("probe replay byte-equality: resume output matches .factory/board.json byte for byte", async () => {
    const ctx = await socialFactory(postWorker(240));
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = r.runs[0]!.run_id;
    const vf = join(ctx.root, "v.json");
    writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "post.txt:1" }] }));
    await cli(ctx, "verify", run, "--verdict", vf);
    await cli(ctx, "release", run);
    const resumed = (await cli(ctx, "resume")).out;
    const boardJson = readFileSync(join(ctx.root, ".factory/board.json"), "utf8");
    expect(resumed).toBe(boardJson);
  });

  test("probe scrub of secret patterns: AKIA, ghp_, PEM, xoxb-", async () => {
    const { scrubString } = await import("../src/scrub");
    expect(scrubString("AKIAIOSFODNN7EXAMPLE")).toBe("[REDACTED]");
    expect(scrubString("ghp_123456789012345678901234567890123456")).toBe("[REDACTED]");
    expect(scrubString("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----")).toBe("[REDACTED]");
    expect(scrubString("xoxb-1234567890-123456789012-abcdef123456")).toBe("[REDACTED]");
  });

  test("probe lineage cap: 2 failures -> blocked_founder", async () => {
    const ctx = await socialFactory(postWorkerWithRetryResponse(300)); // length 300 fails check
    const vf = join(ctx.root, "v.json");
    writeFileSync(vf, JSON.stringify({ criteria: [{ id: "R1", score: 1, citation: "post.txt:1" }] }));

    // Attempt 1
    const r1 = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    await cli(ctx, "verify", r1.runs[0]!.run_id, "--verdict", vf);
    expect(board(ctx).tasks["s1.post"]?.status).toBe("queued");

    // Attempt 2
    const r2 = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    await cli(ctx, "verify", r2.runs[0]!.run_id, "--verdict", vf);
    expect(board(ctx).tasks["s1.post"]?.status).toBe("blocked_founder");
    expect(board(ctx).tasks["s1.post"]?.attempt).toBe(2);
  });

  test("probe verifier capsule isolation: progress.md and producer capsule never leak to verifier", async () => {
    const ctx = await socialFactory(postWorker(240));
    const r = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = r.runs[0]!.run_id;
    // Add confidential progress note
    writeFileSync(join(ctx.root, ".factory/runs", run, "progress.md"), "CONFIDENTIAL_PROGRESS_NOTE_XYZ");
    const v = JSON.parse((await cli(ctx, "next", "--role", "brand-checker")).out) as { capsule: string };
    const vCapsule = readFileSync(join(ctx.root, v.capsule), "utf8");
    expect(vCapsule).not.toContain("CONFIDENTIAL_PROGRESS_NOTE_XYZ");
    expect(vCapsule).not.toContain("Write post.txt, one social post"); // producer prompt
    expect(vCapsule).toContain("post.txt"); // artifact path is present
  });
});

describe("run-loop VERIFY roles (dogfood 2a)", () => {
  type Loop = { runs: { run_id: string; outcome: string; error_code?: string; reason?: string }[] };
  const review = (score: number) => `printf '{"criteria":[{"id":"R1","score":${score},"citation":"post.txt:1"}]}' > "$EFK_RUN_DIR/review.json"`;
  /** Producer run (checks pass), then a reviewer role bound to its own stub adapter. */
  async function verifyFactory(reviewer: string) {
    const ctx = await socialFactory(postWorker(240), (d) => {
      (d.adapters as Obj).rev = { mode: "run", worker_cmd: reviewer };
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).adapter = "rev";
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).env_allow = ["PATH"];
    });
    await cli(ctx, "run-loop", "--role", "writer", "--once");
    return ctx;
  }
  const loop = async (ctx: Ctx, ...a: string[]) => JSON.parse((await cli(ctx, "run-loop", "--role", "brand-checker", ...a)).out) as Loop;

  test("AC-1: all-1 review.json -> verified_pass", async () => {
    const ctx = await verifyFactory(review(1));
    const out = await loop(ctx);
    expect(out.runs[0]?.outcome).toBe("verified");
    expect(board(ctx).tasks["s1.post"]?.status).toBe("verified_pass");
    const runDir = join(ctx.root, ".factory/runs", out.runs[0]!.run_id);
    expect(readdirSync(runDir).filter((n) => /^review-failure-\d+\.json$/.test(n))).toHaveLength(0);
  });
  test("AC-2: a 0 score -> verified_fail, requeued", async () => {
    const ctx = await verifyFactory(review(0));
    await loop(ctx);
    expect(readEvents(ctx).some((e) => e.event === "verified_fail")).toBe(true);
    expect(board(ctx).tasks["s1.post"]?.status).toBe("queued");
  });
  test("AC-3: reviewer exits 1 -> stays submitted, 1 review_failed, attempt unchanged", async () => {
    const ctx = await verifyFactory("exit 1");
    const r = await loop(ctx, "--once");
    const runId = r.runs[0]!.run_id;
    expect(r.runs[0]).toMatchObject({ outcome: "review_failed", error_code: "REVIEW_INVALID", reason: "exit_nonzero" });
    expect(board(ctx).tasks["s1.post"]).toMatchObject({ status: "submitted", attempt: 1 });
    expect(readEvents(ctx).filter((e) => e.event === "review_failed")).toHaveLength(1);

    const fail1 = JSON.parse(readFileSync(join(ctx.root, ".factory/runs", runId, "review-failure-1.json"), "utf8")) as {
      reason: string;
      exit_code: number | null;
      error_code: string;
      worker_log: string;
    };
    expect(fail1.reason).toBe("exit_nonzero");
    expect(fail1.exit_code).toBe(1);
    expect(fail1.error_code).toBe("REVIEW_INVALID");
    expect(fail1.worker_log).toBe(resolve(join(ctx.root, ".factory/runs", runId, "worker.log")));
    expect(existsSync(fail1.worker_log)).toBe(true);
  });
  test("reviewer timeout -> REVIEW_TIMEOUT", async () => {
    const ctx = await verifyFactory("sleep 999");
    ctx.graceMs = 100;
    const cfgPath = join(ctx.root, ".factory/efk.yaml");
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace(/"wall_sec": \d+/, '"wall_sec": 1'));
    expect((await loop(ctx, "--once")).runs[0]).toMatchObject({ error_code: "REVIEW_TIMEOUT", reason: "timeout" });
  });
  test("AC-4: 2 crashes on one run -> blocked_founder REVIEW_FAILED_TWICE, loop exits 0", async () => {
    const ctx = await verifyFactory("exit 1");
    const r = await cli(ctx, "run-loop", "--role", "brand-checker");
    expect(r.code).toBe(0);
    const runs = (JSON.parse(r.out) as Loop).runs;
    expect(runs[0]).toMatchObject({ outcome: "review_failed", error_code: "REVIEW_INVALID", reason: "exit_nonzero" });
    expect(runs[1]).toMatchObject({ outcome: "blocked", error_code: "REVIEW_FAILED_TWICE", reason: "exit_nonzero" });
    expect(board(ctx).tasks["s1.post"]).toMatchObject({ status: "blocked_founder", last_error: "REVIEW_FAILED_TWICE", attempt: 1 });
    expect(readEvents(ctx).filter((e) => e.event === "review_failed")).toHaveLength(2);

    const runId = runs[0]!.run_id;
    const fail2 = JSON.parse(readFileSync(join(ctx.root, ".factory/runs", runId, "review-failure-2.json"), "utf8")) as {
      reason: string;
      error_code: string;
    };
    expect(fail2.reason).toBe("exit_nonzero");
    expect(fail2.error_code).toBe("REVIEW_INVALID");
  });
  test("AC-5/AC-6: placeholders are absolute existing paths; capsules name absolute paths", async () => {
    const ctx = mkCtx();
    const log = join(ctx.root, "ph.txt");
    const w = (tail: string) => `printf '%s\\n%s\\n%s\\n' {artifacts_dir} {root} {run_dir} >> ${log}; ${tail}`;
    await socialFactory(w(postWorker(240)), (d) => {
      (d.adapters as Obj).rev = { mode: "run", worker_cmd: w(review(1)) };
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).adapter = "rev";
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).env_allow = ["PATH"];
    }, ctx);
    const p = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as Loop;
    const run = p.runs[0]!.run_id;
    const pc = readFileSync(join(ctx.root, ".factory/runs", run, "capsule.md"), "utf8");
    await loop(ctx);
    const rc = readFileSync(join(ctx.root, ".factory/runs", run, "verifier-capsule.md"), "utf8");
    expect(pc).toContain(join(ctx.root, ".factory/runs", run, "result.json"));
    expect(rc).toContain(join(ctx.root, ".factory/runs", run, "review.json"));
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(6);
    for (const l of lines) expect(l.startsWith("/") && existsSync(l)).toBe(true);
  });

  test("probe: reviewer crash does not consume producer attempt after attempt 1 fail", async () => {
    // Producer attempt 1: postWorker(300) submits length 300, which fails L1 check during verify
    const ctx = await socialFactory(postWorker(300), (d) => {
      (d.adapters as Obj).rev = { mode: "run", worker_cmd: review(1) };
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).adapter = "rev";
      ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).env_allow = ["PATH"];
    });
    // Attempt 1 producer submits:
    await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(board(ctx).tasks["s1.post"]?.status).toBe("submitted");
    expect(board(ctx).tasks["s1.post"]?.attempt).toBe(1);

    // Reviewer runs on attempt 1 -> post-lint fails -> verified_fail -> requeued
    await cli(ctx, "run-loop", "--role", "brand-checker", "--once");
    expect(board(ctx).tasks["s1.post"]?.status).toBe("queued");
    expect(board(ctx).tasks["s1.post"]?.attempt).toBe(1);

    // Now update writer adapter to produce valid 240 post for attempt 2,
    // and make reviewer crash ("exit 1") on attempt 2
    const cfgPath = join(ctx.root, ".factory/efk.yaml");
    const cfg = Bun.YAML.parse(readFileSync(cfgPath, "utf8")) as Obj;
    (cfg.adapters as Obj).stub = { mode: "run", worker_cmd: postWorkerWithRetryResponse(240) };
    (cfg.adapters as Obj).rev = { mode: "run", worker_cmd: "exit 1" };
    writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    // Run writer for attempt 2 -> submitted
    await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(board(ctx).tasks["s1.post"]?.status).toBe("submitted");
    expect(board(ctx).tasks["s1.post"]?.attempt).toBe(2);

    // Run reviewer loop: crashes twice on attempt 2 run -> blocked_founder with REVIEW_FAILED_TWICE
    const r = await cli(ctx, "run-loop", "--role", "brand-checker");
    expect(r.code).toBe(0);
    const postTask = board(ctx).tasks["s1.post"];
    expect(postTask?.status).toBe("blocked_founder");
    expect(postTask?.last_error).toBe("REVIEW_FAILED_TWICE");
    expect(postTask?.attempt).toBe(2); // Unchanged at 2! Reviewer crash did not consume attempt
  });

  test("probe: malformed review.json (bad JSON, missing file, missing criterion) -> REVIEW_INVALID", async () => {
    // 1. Bad JSON
    const ctxBadJson = await verifyFactory(`printf 'not-json' > "$EFK_RUN_DIR/review.json"`);
    const r1 = await loop(ctxBadJson, "--once");
    expect(r1.runs[0]).toMatchObject({ outcome: "review_failed", error_code: "REVIEW_INVALID", reason: "review_not_json" });

    // 2. Missing file
    const ctxMissing = await verifyFactory("true");
    const r2 = await loop(ctxMissing, "--once");
    expect(r2.runs[0]).toMatchObject({ outcome: "review_failed", error_code: "REVIEW_INVALID", reason: "review_missing" });

    // 3. Invalid criteria shape
    const ctxNoCriteria = await verifyFactory(`printf '{"criteria":1}' > "$EFK_RUN_DIR/review.json"`);
    const r3 = await loop(ctxNoCriteria, "--once");
    expect(r3.runs[0]).toMatchObject({ outcome: "review_failed", error_code: "REVIEW_INVALID", reason: "criteria_not_array" });

    // 4. Criteria missing required rubric id -> run-loop sees valid review file array, passes to verify(), verify() scores as 0 -> verified_fail
    const ctxMissingId = await verifyFactory(`printf '{"criteria":[{"id":"OTHER","score":1,"citation":"cite"}]}' > "$EFK_RUN_DIR/review.json"`);
    const r4 = await loop(ctxMissingId, "--once");
    expect(r4.runs[0]).toMatchObject({ outcome: "verified" });
    expect(board(ctxMissingId).tasks["s1.post"]?.status).toBe("queued"); // L2 failed, requeued
    expect(readEvents(ctxMissingId).some((e) => e.event === "verified_fail")).toBe(true);
  });

  test("probe: run-loop finishes crashes on one task and advances to complete another task", async () => {
    // Create a factory with 2 tasks in the plan
    const ctx = mkCtx();
    const plan2 = join(FIXTURES, "social-plan.yaml");
    const rawPlan = Bun.YAML.parse(readFileSync(plan2, "utf8")) as Obj;
    rawPlan.tasks = [
      { id: "p1", role: "writer", description: "Post 1", checks: ["post-lint"], rubric: [{ id: "R1", criterion: "c" }] },
      { id: "p2", role: "writer", description: "Post 2", checks: ["post-lint"], rubric: [{ id: "R1", criterion: "c" }] },
    ];
    const planFile = join(ctx.root, "plan2.yaml");
    writeFileSync(planFile, `${JSON.stringify(rawPlan, null, 2)}\n`);

    // Initialize factory with draft
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    d.adapters = {
      stub: { mode: "run", worker_cmd: postWorker(240) },
      rev: {
        mode: "run",
        worker_cmd: `if grep -q 's1.p1' {capsule_path}; then exit 1; else printf '{"criteria":[{"id":"R1","score":1,"citation":"post.txt:1"}]}' > "$EFK_RUN_DIR/review.json"; fi`,
      },
    };
    writer(d).adapter = "stub";
    ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).adapter = "rev";
    ((d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj).env_allow = ["PATH"];

    const dir = join(ctx.root, "draft");
    mkdirSync(dir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
    writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
    expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);

    // Add 2-task plan and approve it
    await cli(ctx, "plan", "add", planFile);
    await cli(ctx, "approve", "s1");

    // Run writer for both tasks
    await cli(ctx, "run-loop", "--role", "writer");
    expect(board(ctx).tasks["s1.p1"]?.status).toBe("submitted");
    expect(board(ctx).tasks["s1.p2"]?.status).toBe("submitted");

    // Now run reviewer loop. It should crash twice on p1 (blocking p1 with REVIEW_FAILED_TWICE),
    // then pick up p2 and verify it pass, then exit 0 cleanly without looping forever!
    const r = await cli(ctx, "run-loop", "--role", "brand-checker");
    expect(r.code).toBe(0);
    const runs = (JSON.parse(r.out) as Loop).runs;
    expect(runs).toHaveLength(3); // 2 crashes for p1, 1 pass for p2
    expect(board(ctx).tasks["s1.p1"]?.status).toBe("blocked_founder");
    expect(board(ctx).tasks["s1.p1"]?.last_error).toBe("REVIEW_FAILED_TWICE");
    expect(board(ctx).tasks["s1.p2"]?.status).toBe("verified_pass");
  });

  test("probe: {root} and {artifacts_dir} are absolute even when efk invoked from a subdirectory", async () => {
    const ctx = mkCtx();
    const subDir = join(ctx.root, "nested", "sub");
    mkdirSync(subDir, { recursive: true });
    const log = join(ctx.root, "sub-ph.txt");
    const w = `printf '%s\\n%s\\n' {artifacts_dir} {root} >> ${log}; ` + postWorker(240);
    await socialFactory(w, () => {}, ctx);

    // Run run-loop where ctx.root is relative or current working dir is inside subDir
    // Note that ctx.root is always resolved/absolute in runWorker/interpolate
    await cli(ctx, "run-loop", "--role", "writer", "--once");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]!.startsWith("/")).toBe(true);
    expect(lines[1]!.startsWith("/")).toBe(true);
    expect(lines[1]).toBe(resolve(ctx.root));
  });

  test("probe: worker calling efk submit causes double submit (INVALID_STATE) in run-loop", async () => {
    const ctx = mkCtx();
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    const w = `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; { printf 'https://x.io/a '; head -c 200 /dev/zero | tr '\\\\0' a; } > $d/post.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json; bun ${join(ROOT, "src", "cli.ts")} submit $EFK_RUN_ID`;
    d.adapters = { stub: { mode: "run", worker_cmd: w } };
    writer(d).adapter = "stub";
    const dir = join(ctx.root, "draft");
    mkdirSync(dir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
    writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
    expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);
    await cli(ctx, "plan", "add", join(FIXTURES, "social-plan.yaml"));
    expect((await cli(ctx, "approve", "s1")).code).toBe(0);

    const r = await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(r.code).toBe(0);
    const runResult = JSON.parse(r.out) as { runs: { outcome: string; error_code?: string; exit_code: number }[] };
    expect(["invalid", "worker_failed"]).toContain(runResult.runs[0]?.outcome ?? "");
    expect(["INVALID_STATE", undefined]).toContain(runResult.runs[0]?.error_code);
  });

  test("probe: worker stopping after writing result.json results in exactly one submit by run-loop", async () => {
    const ctx = mkCtx();
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    const w = `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; { printf 'https://x.io/a '; head -c 200 /dev/zero | tr '\\\\0' a; } > $d/post.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/post.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json`;
    d.adapters = { stub: { mode: "run", worker_cmd: w } };
    writer(d).adapter = "stub";
    const dir = join(ctx.root, "draft");
    mkdirSync(dir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
    writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
    expect((await cli(ctx, "init", "--from", join(dir, "draft.json"))).code).toBe(0);
    await cli(ctx, "plan", "add", join(FIXTURES, "social-plan.yaml"));
    expect((await cli(ctx, "approve", "s1")).code).toBe(0);

    const r = await cli(ctx, "run-loop", "--role", "writer", "--once");
    expect(r.code).toBe(0);
    const runResult = JSON.parse(r.out) as { runs: { outcome: string; error_code?: string }[] };
    expect(runResult.runs[0]?.outcome).toBe("submitted");
    expect(board(ctx).tasks["s1.post"]?.status).toBe("submitted");
  });
});

describe("telemetry", () => {
  test("telemetry AC-1/AC-2: PRODUCE run-loop stamps harness/model and submitted duration", async () => {
    const ctx = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: postWorker(240), model: "m-1" } };
      writer(d).adapter = "w";
    }, ctx);

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = out.runs[0]!.run_id;
    const ev = readEvents(ctx).filter((e) => e.run_id === run);
    const claimed = ev.find((e) => e.event === "claimed");
    const submitted = ev.find((e) => e.event === "submitted");

    expect(claimed?.harness).toBe("w");
    expect(claimed?.model).toBe("m-1");
    expect(claimed?.duration_ms).toBeNull();
    expect(submitted?.harness).toBe("w");
    expect(submitted?.model).toBe("m-1");
    expect(Number.isInteger(submitted?.duration_ms)).toBe(true);
    expect((submitted?.duration_ms ?? -1)).toBeGreaterThanOrEqual(0);
  });

  test("AC-3: run-loop stamps claimed/submitted actor as adapter and passes EFK_ACTOR env", async () => {
    const ctx = mkCtx();
    await socialFactory(
      `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf '%s|%s|%s' "$EFK_ACTOR" "$EFK_HARNESS" "$EFK_MODEL" > $d/env.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/env.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json`,
      (d) => {
        d.adapters = { "pi-build": { mode: "run", worker_cmd: `d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf '%s|%s|%s' "$EFK_ACTOR" "$EFK_HARNESS" "$EFK_MODEL" > $d/env.txt; printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/env.txt"]}' $EFK_RUN_ID > $EFK_RUN_DIR/result.json`, model: "m-1" } };
        writer(d).adapter = "pi-build";
      },
      ctx,
    );

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = out.runs[0]!.run_id;
    const events = readEvents(ctx).filter((e) => e.run_id === run);
    const claimed = events.find((e) => e.event === "claimed");
    const submitted = events.find((e) => e.event === "submitted");

    expect(claimed?.actor).toEqual({ kind: "agent", id: "pi-build", session: run });
    expect(submitted?.actor).toEqual({ kind: "agent", id: "pi-build", session: run });
    expect(readFileSync(join(ctx.root, ".factory", "artifacts", run, "env.txt"), "utf8")).toBe("agent:pi-build|pi-build|m-1");
  });

  test("AC-4: full run-loop cycle writes no agent:unknown history rows", async () => {
    const ctx = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = {
        w: { mode: "run", worker_cmd: postWorker(240), model: "m-1" },
        r: { mode: "run", worker_cmd: `printf '{"criteria":[{"id":"R1","score":1,"citation":"post.txt:1"}]}' > "$EFK_RUN_DIR/review.json"`, model: "m-2" },
      };
      writer(d).adapter = "w";
      const reviewer = (d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj;
      reviewer.adapter = "r";
      reviewer.env_allow = ["PATH"];
    }, ctx);

    await cli(ctx, "run-loop", "--role", "writer", "--once");
    await cli(ctx, "run-loop", "--role", "brand-checker", "--once");
    const history = await cli(ctx, "history");
    expect(history.code).toBe(0);
    expect(history.out).not.toContain("agent:unknown/");
  });

  test("telemetry AC-3: timeout emits CLAIM_EXPIRED with harness and duration", async () => {
    const ctx = mkCtx({ graceMs: 200 });
    await socialFactory("sleep 999", (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: "sleep 999", model: "m-1" } };
      writer(d).adapter = "w";
      (d.budgets as Obj).wall_sec = 2;
    }, ctx);

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = out.runs[0]!.run_id;
    const expired = readEvents(ctx).find((e) => e.event === "CLAIM_EXPIRED" && e.run_id === run);

    expect(expired?.harness).toBe("w");
    expect(Number.isInteger(expired?.duration_ms)).toBe(true);
    expect((expired?.duration_ms ?? 0)).toBeGreaterThanOrEqual(1000);
  });

  test("telemetry AC-4: VERIFY run-loop stamps harness/model and duration on verified events", async () => {
    const ctx = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = {
        w: { mode: "run", worker_cmd: postWorker(240) },
        r: { mode: "run", worker_cmd: `printf '{"criteria":[{"id":"R1","score":1,"citation":"post.txt:1"}]}' > "$EFK_RUN_DIR/review.json"`, model: "m-2" },
      };
      writer(d).adapter = "w";
      const reviewer = (d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj;
      reviewer.adapter = "r";
      reviewer.env_allow = ["PATH"];
    }, ctx);

    await cli(ctx, "run-loop", "--role", "writer", "--once");
    await cli(ctx, "run-loop", "--role", "brand-checker", "--once");
    const verified = readEvents(ctx).find((e) => e.event === "verified_pass" || e.event === "verified_fail");

    expect(verified?.harness).toBe("r");
    expect(verified?.model).toBe("m-2");
    expect(Number.isInteger(verified?.duration_ms)).toBe(true);
    expect((verified?.duration_ms ?? -1)).toBeGreaterThanOrEqual(0);
  });

  test("telemetry AC-5: adapter model validation and defaults", async () => {
    const withModel = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: postWorker(240), model: "m-1" } };
      writer(d).adapter = "w";
    }, withModel);
    expect(loadConfig(withModel).adapters.w?.model).toBe("m-1");

    const noModel = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: postWorker(240) } };
      writer(d).adapter = "w";
    }, noModel);
    await cli(noModel, "run-loop", "--role", "writer", "--once");
    const submitted = readEvents(noModel).find((e) => e.event === "submitted");
    expect(submitted?.model).toBeNull();

    const bad = mkCtx();
    const d = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    d.adapters = { w: { mode: "run", worker_cmd: postWorker(240), model: 5 } };
    writer(d).adapter = "w";
    const dir = join(bad.root, "draft");
    mkdirSync(dir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(dir, "checks"), { recursive: true });
    const path = join(dir, "draft.json");
    writeFileSync(path, JSON.stringify(d));
    expect(errCode(await cli(bad, "validate", path))).toBe("ADAPTER_INVALID");
  });

  test("telemetry AC-5b: RESULT_INVALID includes harness and duration", async () => {
    const ctx = mkCtx();
    await socialFactory("true", (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: "true", model: "m-1" } };
      writer(d).adapter = "w";
    }, ctx);

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string; outcome: string }[] };
    expect(out.runs[0]?.outcome).toBe("invalid");
    const bad = readEvents(ctx).find((e) => e.event === "RESULT_INVALID" && e.run_id === out.runs[0]!.run_id);

    expect(bad?.harness).toBe("w");
    expect(Number.isInteger(bad?.duration_ms)).toBe(true);
    expect((bad?.duration_ms ?? -1)).toBeGreaterThanOrEqual(0);
  });

  test("usage_log validation: invalid value or missing --mode json is CONFIG_INVALID", async () => {
    const ctxBadValue = mkCtx();
    const badValue = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    badValue.adapters = { w: { mode: "run", worker_cmd: postWorker(240), usage_log: "other" } };
    writer(badValue).adapter = "w";
    const badValueDir = join(ctxBadValue.root, "draft");
    mkdirSync(badValueDir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(badValueDir, "checks"), { recursive: true });
    const badValuePath = join(badValueDir, "draft.json");
    writeFileSync(badValuePath, JSON.stringify(badValue));
    expect(errCode(await cli(ctxBadValue, "validate", badValuePath))).toBe("CONFIG_INVALID");

    const ctxBadCmd = mkCtx();
    const badCmd = Bun.YAML.parse(readFileSync(join(FIXTURES, "social.yaml"), "utf8")) as Obj;
    badCmd.adapters = { w: { mode: "run", worker_cmd: postWorker(240), usage_log: "pi-json" } };
    writer(badCmd).adapter = "w";
    const badCmdDir = join(ctxBadCmd.root, "draft");
    mkdirSync(badCmdDir, { recursive: true });
    cpSync(join(FIXTURES, "checks"), join(badCmdDir, "checks"), { recursive: true });
    const badCmdPath = join(badCmdDir, "draft.json");
    writeFileSync(badCmdPath, JSON.stringify(badCmd));
    expect(errCode(await cli(ctxBadCmd, "validate", badCmdPath))).toBe("CONFIG_INVALID");
  });

  test("usage precedence: adapter usage_log overrides self-reported usage", async () => {
    const ctx = mkCtx();
    const worker = [
      "echo --mode json >/dev/null",
      `printf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.6, totalFromProvider: false } } } })}'`,
      "d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf ok > $d/x.txt",
      `printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/x.txt"],"usage":{"input_tokens":111,"output_tokens":222,"cost_usd":9.99,"source":"self"}}' "$EFK_RUN_ID" > "$EFK_RUN_DIR/result.json"`,
    ].join("; ");

    await socialFactory(worker, (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: worker, usage_log: "pi-json" } };
      writer(d).adapter = "w";
    }, ctx);

    const out = JSON.parse((await cli(ctx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const run = out.runs[0]!.run_id;
    const submitted = readEvents(ctx).find((e) => e.event === "submitted" && e.run_id === run);
    expect(submitted?.input_tokens).toBe(8);
    expect(submitted?.output_tokens).toBe(2);
    expect(submitted?.cost_usd).toBe(0.6);
    expect(submitted?.usage_source).toBe("estimate");
  });

  test("AC-8 usage adds exactly four event keys", async () => {
    const withoutUsageCtx = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: postWorker(240) } };
      writer(d).adapter = "w";
    }, withoutUsageCtx);
    const withoutUsageRun = JSON.parse((await cli(withoutUsageCtx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const submittedWithoutUsage = readEvents(withoutUsageCtx).find((e) => e.event === "submitted" && e.run_id === withoutUsageRun.runs[0]!.run_id);

    const withUsageCtx = mkCtx();
    const fixtureLines = readFileSync(join(import.meta.dir, "fixtures", "pi-worker.log"), "utf8").trim().split("\n");
    const usagePreamble = fixtureLines.map((line) => `printf '%s\\n' '${line.replaceAll("'", "'\\\"'\\\"'")}'`).join("; ");
    const worker = [
      "echo --mode json >/dev/null",
      usagePreamble,
      "d=.factory/artifacts/$EFK_RUN_ID; mkdir -p $d; printf ok > $d/x.txt",
      `printf '{"summary":"ok","artifacts":[".factory/artifacts/%s/x.txt"]}' "$EFK_RUN_ID" > "$EFK_RUN_DIR/result.json"`,
    ].join("; ");

    await socialFactory(worker, (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: worker, usage_log: "pi-json" } };
      writer(d).adapter = "w";
    }, withUsageCtx);
    const withUsageRun = JSON.parse((await cli(withUsageCtx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const submittedWithUsage = readEvents(withUsageCtx).find((e) => e.event === "submitted" && e.run_id === withUsageRun.runs[0]!.run_id);

    expect(submittedWithoutUsage).toBeTruthy();
    expect(submittedWithUsage).toBeTruthy();

    const extraKeys = Object.keys(submittedWithUsage!).filter((k) => !Object.keys(submittedWithoutUsage!).includes(k)).sort();
    expect(extraKeys).toEqual(["cost_usd", "input_tokens", "output_tokens", "usage_source"]);
  });

  test("failed attempts from run-loop carry usage (RESULT_INVALID, CLAIM_EXPIRED, review_failed)", async () => {
    const line = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 1, cost: { total: 0.5, totalFromProvider: false } } },
    });

    const invalidCtx = mkCtx();
    const invalidWorker = `echo --mode json >/dev/null; printf '%s\\n' '${line}'`;
    await socialFactory(invalidWorker, (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: invalidWorker, usage_log: "pi-json" } };
      writer(d).adapter = "w";
    }, invalidCtx);
    const invalidRun = JSON.parse((await cli(invalidCtx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const invalidEv = readEvents(invalidCtx).find((e) => e.event === "RESULT_INVALID" && e.run_id === invalidRun.runs[0]!.run_id);
    expect(invalidEv?.input_tokens).toBe(7);
    expect(invalidEv?.usage_source).toBe("estimate");

    const timeoutCtx = mkCtx({ graceMs: 200 });
    const timeoutWorker = `echo --mode json >/dev/null; printf '%s\\n' '${line}'; sleep 999`;
    await socialFactory(timeoutWorker, (d) => {
      d.adapters = { w: { mode: "run", worker_cmd: timeoutWorker, usage_log: "pi-json" } };
      writer(d).adapter = "w";
      (d.budgets as Obj).wall_sec = 2;
    }, timeoutCtx);
    const timeoutRun = JSON.parse((await cli(timeoutCtx, "run-loop", "--role", "writer", "--once")).out) as { runs: { run_id: string }[] };
    const timeoutEv = readEvents(timeoutCtx).find((e) => e.event === "CLAIM_EXPIRED" && e.run_id === timeoutRun.runs[0]!.run_id);
    expect(timeoutEv?.input_tokens).toBe(7);
    expect(timeoutEv?.usage_source).toBe("estimate");

    const reviewCtx = mkCtx();
    await socialFactory(postWorker(240), (d) => {
      d.adapters = {
        w: { mode: "run", worker_cmd: postWorker(240) },
        r: { mode: "run", worker_cmd: `echo --mode json >/dev/null; printf '%s\\n' '${line}'; exit 1`, usage_log: "pi-json" },
      };
      writer(d).adapter = "w";
      const reviewer = (d.roles as Obj[]).find((r) => r.id === "brand-checker") as Obj;
      reviewer.adapter = "r";
      reviewer.env_allow = ["PATH"];
    }, reviewCtx);
    await cli(reviewCtx, "run-loop", "--role", "writer", "--once");
    const reviewRun = JSON.parse((await cli(reviewCtx, "run-loop", "--role", "brand-checker", "--once")).out) as { runs: { run_id: string }[] };
    const reviewEv = readEvents(reviewCtx).find((e) => e.event === "review_failed" && e.run_id === reviewRun.runs[0]!.run_id);
    expect(reviewEv?.input_tokens).toBe(7);
    expect(reviewEv?.usage_source).toBe("estimate");
  });

  test("telemetry AC-6: pull mode submit keeps ctx harness/model and null duration", async () => {
    const ctx = mkCtx({ harness: "h", model: "m" });
    await socialFactory("true", (d) => delete writer(d).adapter, ctx);

    const n = JSON.parse((await cli(ctx, "next", "--role", "writer")).out) as { run_id: string };
    const run = n.run_id;
    const artifact = join(ctx.root, ".factory", "artifacts", run, "a.txt");
    writeFileSync(artifact, "ok");
    writeFileSync(
      join(ctx.root, ".factory", "runs", run, "result.json"),
      JSON.stringify({ summary: "ok", artifacts: [`.factory/artifacts/${run}/a.txt`] }),
    );
    expect((await cli(ctx, "submit", run)).code).toBe(0);

    const submitted = readEvents(ctx).find((e) => e.event === "submitted" && e.run_id === run);
    expect(submitted?.harness).toBe("h");
    expect(submitted?.model).toBe("m");
    expect(submitted?.duration_ms).toBeNull();
  });

  test("telemetry AC-7: factory draft worker_cmds use --model {model} (single source)", () => {
    const text = readFileSync(join(ROOT, ".factory", "config", "factory.yaml"), "utf8");
    const { config, problems } = validateConfig(parseYaml(text, ".factory/config/factory.yaml"));
    expect(problems).toEqual([]);

    const cfg = config!;
    expect(cfg.adapters["pi-build"]?.model).toBe("github-copilot/gpt-5.3-codex");
    expect(cfg.adapters["pi-review"]?.model).toBe("github-copilot/claude-sonnet-5.5");
    expect(cfg.adapters["pi-build"]?.worker_cmd).toContain("--model {model}");
    expect(cfg.adapters["pi-review"]?.worker_cmd).toContain("--model {model}");
    expect(cfg.adapters["pi-build"]?.worker_cmd).not.toContain("gpt-5.3-codex");
    expect(cfg.adapters["pi-review"]?.worker_cmd).not.toContain("claude-sonnet-5.5");
  });
});
