export type CommandSpec = {
  verb: string;
  args: string;
  flags: string[];
  json: string;
  supportsOpId: boolean;
  human?: boolean;
  help?: string;
};

export const COMMANDS: readonly CommandSpec[] = [
  { verb: "apply", args: "[draft]", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{\"changes\":{...},\"confirm\":\"...\"} or {\"ok\":true}", supportsOpId: true, human: true },
  { verb: "approve", args: "<plan>", flags: ["--autonomous", "--no-autonomous", "--by-chat", "--quote <text>", "--confirm <token>"], json: "{\"ok\":true}", supportsOpId: true, human: true },
  { verb: "audit", args: "", flags: [], json: "findings JSON", supportsOpId: false, help: "audit                   lint FACTORY.md, role prompts and plan descriptions for prompt debt" },
  { verb: "autonomy", args: "off <plan>", flags: ["--reason <text>"], json: "{\"ok\":true}", supportsOpId: true },
  { verb: "board", args: "", flags: [], json: "{state_version,plans,tasks}", supportsOpId: true },
  { verb: "cancel", args: "<task_id>", flags: ["--reason <text>", "--by-chat", "--quote <text>"], json: "{\"ok\":true,\"was\":\"...\",\"cleanup\":\"done|failed|none\"}", supportsOpId: true, human: true },
  { verb: "compile-workflows", args: "<workflows.md>", flags: ["--out <draft.yaml>", "--name <factory name>"], json: "YAML text", supportsOpId: false },
  { verb: "config", args: "", flags: ["--json"], json: "{path,model:{value,source},autonomy:{default:{value,source}}}", supportsOpId: false },
  { verb: "daemon", args: "", flags: ["--once", "--interval <sec>"], json: "{ok:true}", supportsOpId: false, help: "daemon [--once] [--interval <sec>]   run supervised factory loop" },
  { verb: "daemon", args: "resume <role|all|budget>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{ok:true}", supportsOpId: false, human: true, help: "daemon resume <role|all|budget>   resume paused role(s) or budget pause" },
  { verb: "daemon", args: "status", flags: [], json: "{pid,running,started_at,last_tick_at,ticks,last_tick,service}", supportsOpId: false, help: "daemon status          show daemon status and heartbeat (read-only)" },
  { verb: "doctor", args: "", flags: ["--canary", "--adapter <name>", "--json"], json: "text or {skills_audit,findings[,canary,adapter,nonce]}", supportsOpId: false },
  { verb: "exec", args: "<file> [args...]", flags: [], json: "script stdout", supportsOpId: false },
  { verb: "factories", args: "[forget <id> | reassign-port <id>]", flags: ["--json"], json: "{factories:[...]} | {ok:true,...}", supportsOpId: false },
  { verb: "guide", args: "", flags: ["--reference", "--draft-template", "--check-template", "--plan-template", "--harness <id>", "--name <factory name>"], json: "Markdown text", supportsOpId: false },
  { verb: "harness", args: "", flags: ["--json", "install [--harness <id>] [--only <integration>] [--dry-run]", "uninstall [--harness <id>] [--only <integration>] [--dry-run]"], json: "{id,source,signals,capabilities,integrations:[{id,capability,status}]} | {harness,changed,installs} | {harness,changed,removed}", supportsOpId: false },
  { verb: "harness", args: "guard", flags: ["--worktree-dir <rel>"], json: "stdin JSON guard; exit 0 allow, 2 deny", supportsOpId: false },
  { verb: "history", args: "", flags: ["--task <id>", "--plan <id>", "--json"], json: "rows JSON or text", supportsOpId: false },
  { verb: "import-workflows", args: "<workflows.md>", flags: [], json: "{\"ok\":true,\"imported\":N,\"duplicate\":N,\"incomplete\":[{id,missing}]}", supportsOpId: true },
  { verb: "improve", args: "", flags: ["--since <ISO>", "--all"], json: "draft plan path in .factory/proposals/ (never approves)", supportsOpId: false, help: "improve [--since ISO] [--all]     write a draft improvement plan to .factory/proposals/ (never approves)" },
  { verb: "init", args: "([--from <draft>] | --example <name>)", flags: [], json: "{\"ok\":true}", supportsOpId: true },
  { verb: "install-self", args: "", flags: ["--json", "--dir <path>"], json: "{path,version,sha256,changed,on_path,quarantined}", supportsOpId: false },
  { verb: "introspect", args: "", flags: ["--since <ISO>", "--all"], json: "metrics JSON (read-only)", supportsOpId: false, help: "introspect [--since ISO] [--all]  per-run metrics and failure clusters (read-only; --all keeps stale clusters)" },
  { verb: "lessons", args: "approve <role>/<id>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{ok:true}", supportsOpId: true, human: true },
  { verb: "lessons", args: "list [--role <role>] [--history]", flags: ["--json"], json: "{lessons:[{role,id,path,state,version,rule,sources[,history]}]}", supportsOpId: false },
  { verb: "lessons", args: "propose [--since <ISO>]", flags: ["--json"], json: "{proposed:[{role,id,path}]}", supportsOpId: false },
  { verb: "lessons", args: "revert <role>/<id>", flags: ["--reason <text>", "--by-chat", "--quote <text>", "--confirm <token>"], json: "{ok:true}", supportsOpId: true, human: true },
  { verb: "migrate", args: "", flags: [], json: "{ok:true,...}", supportsOpId: true },
  { verb: "next", args: "--role <role>", flags: ["--json"], json: "{task,run_id,...}", supportsOpId: true },
  { verb: "notifications", args: "", flags: ["--json"], json: "{items:[{key,kind,id,title,body,since,link}]}", supportsOpId: false, help: "notifications [--json]  read-only notification feed with links" },
  { verb: "notify", args: "", flags: ["--test", "--json"], json: "{ok:true,...}", supportsOpId: false, help: "notify [--test] [--json]     notify user via OS notifications when factory waits on them" },
  { verb: "pending", args: "", flags: ["--json"], json: "{items:[{kind,id,summary,confirm,command}]} (read-only)", supportsOpId: false, help: "pending [--json]        decisions waiting on a human, with confirm tokens (read-only)" },
  { verb: "plan", args: "add <file>", flags: ["--responses <file>"], json: "{\"plan_id\":\"p1\"}", supportsOpId: true },
  { verb: "plan", args: "review <plan_id>", flags: ["--allow-unknown-author"], json: "{plan_id,plan_sha256,verdict,reviewer_model,blockers,notes,review_path,capsule}", supportsOpId: true },
  { verb: "reject", args: "<plan_id|run_id>", flags: ["--reason <text>", "--by-chat", "--quote <text>", "--confirm <token>"], json: "{\"ok\":true}", supportsOpId: true, human: true },
  { verb: "release", args: "<run>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{\"ok\":true}", supportsOpId: true, human: true },
  { verb: "render", args: "", flags: [], json: "{\"ok\":true}", supportsOpId: true },
  { verb: "resume", args: "", flags: [], json: "{state_version,plans,tasks}", supportsOpId: false },
  { verb: "roles", args: "diff <id>", flags: [], json: "unified diff text", supportsOpId: false },
  { verb: "roles", args: "approve <id>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{ok:true}", supportsOpId: true, human: true },
  { verb: "run-loop", args: "--role <role>", flags: ["--once"], json: "{\"runs\":[...]}", supportsOpId: false },
  { verb: "runs", args: "prune", flags: ["--days <n>", "--dry-run"], json: "{\"removed\":[run ids]}", supportsOpId: false, help: "runs prune [--days <n>] [--dry-run]   delete run folders older than runs.retention_days (default 6)" },
  { verb: "skills", args: "suggest [--role <id>] [--query <text>] [--candidate skills.sh:o/r/name ...] [--wide]", flags: ["--json"], json: "text list or {suggestions:[{for,skills:[...]}]}", supportsOpId: false },
  { verb: "skills", args: "audit <source>", flags: [], json: "{ok,source,sha,skill_dir_sha256,verdict,reasons}", supportsOpId: true },
  { verb: "skills", args: "show <source>", flags: [], json: "warning header + SKILL.md", supportsOpId: false },
  { verb: "skills", args: "ref <source> --role <id> [--note <text>]", flags: [], json: "{ok:true,source,sha,url}", supportsOpId: true },
  { verb: "skills", args: "unref <source> --role <id>", flags: [], json: "{ok:true}", supportsOpId: true },
  { verb: "skills", args: "list", flags: [], json: "{roles:{approved_sha256,references[{source,sha,tier,audit_verdict,...}]}}", supportsOpId: false },
  { verb: "stats", args: "", flags: ["--history"], json: "stats JSON", supportsOpId: false },
  { verb: "submit", args: "<run>", flags: [], json: "{\"ok\":true}", supportsOpId: true },
  { verb: "unblock", args: "<task_id>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{\"ok\":true}", supportsOpId: true, human: true },
  { verb: "unlock", args: "--force", flags: ["--by-chat", "--quote <text>"], json: "{\"ok\":true,...}", supportsOpId: true, human: true },
  { verb: "validate", args: "[draft]", flags: [], json: "{\"ok\":true}", supportsOpId: false },
  { verb: "verify", args: "<run> --verdict <file>", flags: [], json: "{\"pass\":true|false}", supportsOpId: true },
  { verb: "wait", args: "", flags: ["--since <seq>", "--timeout <sec>", "--only human", "--json"], json: "{cursor,timed_out,changes,pending}", supportsOpId: false, help: "wait [--since <seq>] [--timeout <sec>] [--only human] [--json]   block until factory changes" },
  { verb: "watch", args: "", flags: ["--port <n>", "--once"], json: "view text with --once", supportsOpId: false },
  { verb: "workflows", args: "gaps [<id>]", flags: ["--json"], json: "[{id,only_stated,only_observed,order_differs}] (read-only)", supportsOpId: false },
  { verb: "workflows", args: "diff <id>", flags: [], json: "unified diff text", supportsOpId: false },
  { verb: "workflows", args: "approve <id>", flags: ["--by-chat", "--quote <text>", "--confirm <token>"], json: "{ok:true}", supportsOpId: true, human: true },
] as const;

export const HUMAN_COMMAND_SPECS = COMMANDS.filter((c) => c.human);
export const HUMAN_VERBS = HUMAN_COMMAND_SPECS.map((c) => [c.verb, c.args].filter(Boolean).join(" "));
