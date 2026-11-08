import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

type PlanTask = { id: string; role: string; rubric?: Array<{ id: string }> };

type Plan = { id: string; tasks: PlanTask[] };

function withRestrictedPath(base: NodeJS.ProcessEnv, pathValue: string): NodeJS.ProcessEnv {
  const key = Object.keys(base).find((k) => k.toLowerCase() === "path") ?? "PATH";
  return { ...base, [key]: pathValue };
}

function run(binary: string, cwd: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const r = spawnSync(binary, args, { cwd, env, encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`efk ${args.join(" ")} failed (${r.status})\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  }
  return r.stdout;
}

function main() {
  const arg = process.argv[2];
  if (!arg) {
    process.stderr.write("usage: bun scripts/portable-smoke.ts <efk-binary>\n");
    process.exit(2);
  }

  const binary = resolve(arg);
  if (!existsSync(binary)) {
    throw new Error(`binary not found: ${binary}`);
  }

  const repoRoot = resolve(import.meta.dir, "..");
  const source = join(repoRoot, "examples", "content-marketing");
  const workRoot = mkdtempSync(join(tmpdir(), "efk-portable-smoke-"));
  const work = join(workRoot, "content-marketing");
  cpSync(source, work, { recursive: true });

  const systemPath = process.platform === "win32" ? "C:\\Windows\\System32" : "/usr/bin:/bin";
  const restrictedPath = `${dirname(binary)}${delimiter}${systemPath}`;
  const cleanEnv = { ...process.env };
  delete cleanEnv.EFK_RUN_ID;
  delete cleanEnv.EFK_CAPSULE_PATH;
  const env = withRestrictedPath(cleanEnv, restrictedPath);

  const plan = Bun.YAML.parse(readFileSync(join(work, "plan.yaml"), "utf8")) as Plan;
  const task = plan.tasks[0];
  if (!task) throw new Error("plan.yaml has no tasks");

  run(binary, work, env, ["init", "--from", "factory.yaml"]);

  const efkPath = join(work, ".factory", "efk.yaml");
  const efkCfg = JSON.parse(readFileSync(efkPath, "utf8")) as { approval?: string; checks?: Array<Record<string, unknown>> };
  efkCfg.approval = "chat";
  if (efkCfg.checks?.[0]) efkCfg.checks[0].command = "echo portable-smoke";
  writeFileSync(efkPath, `${JSON.stringify(efkCfg, null, 2)}\n`);

  run(binary, work, env, ["plan", "add", "plan.yaml"]);
  run(binary, work, env, ["approve", plan.id, "--by-chat", "--quote", "yes"]);

  const nextOut = run(binary, work, env, ["next", "--role", task.role, "--json"]);
  const next = JSON.parse(nextOut) as { run_id: string };
  const runId = next.run_id;

  const passFixtureDir = join(work, "fixtures", "pass");
  const artifactsDir = join(work, ".factory", "artifacts", runId);
  mkdirSync(artifactsDir, { recursive: true });
  const fixtureFiles = readdirSync(passFixtureDir);
  for (const name of fixtureFiles) {
    cpSync(join(passFixtureDir, name), join(artifactsDir, name));
  }

  const artifacts = fixtureFiles.map((name) => `.factory/artifacts/${runId}/${name}`);
  writeFileSync(
    join(work, ".factory", "runs", runId, "result.json"),
    `${JSON.stringify({ summary: "portable smoke pass fixture", artifacts })}\n`,
  );

  run(binary, work, env, ["submit", runId]);

  const verdictPath = join(work, "fixtures", "pass-verdict.json");
  const criterionId = task.rubric?.[0]?.id ?? "R1";
  writeFileSync(
    verdictPath,
    `${JSON.stringify({ criteria: [{ id: criterionId, score: 1, citation: "fixtures/pass/post.md:1" }] }, null, 2)}\n`,
  );

  const verifyOut = run(binary, work, env, ["verify", runId, "--verdict", verdictPath]);
  const verify = JSON.parse(verifyOut) as { pass: boolean };
  if (!verify.pass) {
    const details = readFileSync(join(work, ".factory", "runs", runId, "verdict.json"), "utf8");
    throw new Error(`verify did not pass: ${details}`);
  }

  run(binary, work, env, ["release", runId]);

  const boardOut = run(binary, work, env, ["board"]);
  const board = JSON.parse(boardOut) as { tasks?: Record<string, { status?: string }> };
  const taskId = `${plan.id}.${task.id}`;
  if (board.tasks?.[taskId]?.status !== "released") {
    throw new Error(`expected ${taskId} to be released`);
  }

  process.stdout.write(`portable smoke passed for ${binary}\n`);
}

main();
