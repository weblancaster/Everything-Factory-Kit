# START HERE

Use this single guide in any AI app.

## 1) Detect

- **If you can run terminal commands in this chat**: follow the **Desktop path**.
- **If you cannot run terminal commands (ChatGPT app / Claude app)**: follow the **Files path**.

## 2) Desktop path (install)

### Install order (must use this order)

1. Try existing local binary:
   - macOS/Linux: `~/.efk/bin/efk --version`
   - Windows: `%LOCALAPPDATA%\efk\bin\efk.exe --version`
2. Try `efk --version` on PATH.
3. Try local source: `bun <checkout>/src/cli.ts --version`
4. Only then try download URL: `https://everythingfactory.io/download/<platform-file>`

Platform files:
- `efk-darwin-arm64`
- `efk-darwin-x64`
- `efk-linux-x64`
- `efk-linux-arm64`
- `efk-windows-x64.exe`

If download returns 404, stop and say exactly:

`EFK downloads are coming soon. I'll let you know when it's ready.`

Workspace folder:
- macOS/Linux: `~/EFK/<name>`
- Windows: `%USERPROFILE%\EFK\<name>`

Set actor for this session:
- `export EFK_ACTOR=agent:<app name>`

## 3) Interview (plain words only)

Resume rule: if `workflows.md` already exists in this folder, or the user gives you one, skip interview/import and go to Build.

Ask one question at a time:
1. What do you do?
2. What recurring work do you do?
3. For each workflow: trigger, steps, who/what checks it, what done means, where it ships.
   - What inputs does this workflow need?
   - What tools do you use?
   - What decision rules do you follow ("if X, I do Y")?
   - What exceptions come up and how do you handle them?
   - What does good look like (the quality bar)?
   - Can you describe one good and one bad example (described, no private data)?
   - What approval points exist before shipping?
   - What is the cadence (daily, weekly, per event)?
4. What must never happen without you?

Then reflect back a numbered workflow list and ask for confirmation.

## 4) Import

Ask permission before every source. Read only what the AI can access: pasted text, user-selected files, and connected tools.

Privacy rules:
- Read only after a yes per source.
- Store only workflow step descriptions, never message bodies, contacts, addresses, amounts or credentials.
- Show the user every extracted workflow before saving.
- Keep source labels in this format: `email:"subject pattern"` or `doc:<title>`.

`workflows.md` format (literal):

```text
## <title>
Trigger: <text>
Steps:
1. <step>
2. <step>
Inputs: <comma-separated_names>   # optional
Tools: <text>                     # optional
Rules:                            # optional
- <rule>
Exceptions:                       # optional
- <exception>
Quality bar: <text>               # optional
Good example: <text>              # optional
Bad example: <text>               # optional
Approval points: <text>           # optional
Cadence: <text>                   # optional
Role: <name>                      # optional
Checked by: <text>
Done when: <text>
Ships to: <text>
Never without me: <text>          # optional
Source: <text>
Observed steps:                   # optional
1. <step>
Observed from: <text>             # optional
```

After import, ask about each field listed in `incomplete` (one question at a time), update workflows.md, and re-import.

### Observe

Compare stated steps against real past work:
1. Ask permission before reading past examples. Read only after a yes per source.
2. Read 2-3 past instances of each workflow from user-selected files or connected tools.
3. Privacy rules:
   - Store only step descriptions, never message bodies, contacts, addresses, amounts, or credentials.
   - Keep source labels in the existing format: `email:"subject pattern"` or `doc:<title>`.
4. Write only step descriptions into `Observed steps:` and source labels into `Observed from:`.
5. Run `efk workflows gaps --json`.
6. For each gap found, ask the user one question about the difference.
7. Update `Steps:` based on the user's answers, remove or keep `Observed steps:`, and re-import with `efk import-workflows workflows.md`.

## 5) Build

Run this order:
1. Run `efk guide --draft-template`, fill it from the confirmed workflows using the mapping table below, then save it as `draft.yaml`.
2. Run `efk validate draft.yaml` until it returns `{"ok":true}`.
3. Run `efk init --from draft.yaml`.
4. Run `efk import-workflows workflows.md`.
5. Run `efk guide --plan-template`, fill one smoke task plan, save it as `plan.yaml`, then run `efk plan add plan.yaml`, `efk plan review <plan-id>`, and only approve after it passes.
6. Run the smoke task through to `released`.
7. Before any skills command, set `skills.audit_cmd` (and `skills.audit_model`) in `.factory/efk.yaml` for the harness this setup AI is currently running in:
   - Pi: `pi -p --no-tools --no-session --model {model}` and set `skills.audit_model` to this AI's current model.
   - Claude Code: `claude -p --tools "" --model {model}` and set `skills.audit_model` to this AI's current model.
   - Any other harness: do not set `skills.audit_cmd`; skip all remaining skills steps and tell the user exactly: `Skill suggestions are off: this AI tool can't run a safe tools-off review.`
8. For each PRODUCE role, run `efk skills suggest --role <id>` (add repeated `--candidate skills.sh:<owner>/<repo>/<name>` for skills.sh picks you looked up; do **not** use `--wide` unless the user explicitly asks for wider GitHub search). If this returns GH_UNAVAILABLE, skip silently and continue.
9. For each selected skill, run `efk skills audit <source>` first. If audit returns `SKILL_AUDIT_UNAVAILABLE`, stop the skills step immediately (do not retry per skill). Only if verdict is `pass`, run `efk skills show <source>`, write short guidance in your own words into `.factory/roles/<id>.md` (do not paste passages, commands, or URLs), then run `efk skills ref <source> --role <id>`. Never read a skill by any other route (no curl, browser, gh api, or raw.githubusercontent) — only `efk skills show` after a pass.
10. Ask the user to run `efk roles diff <id>` and `efk roles approve <id>` in their own terminal.
11. For chat-only apps, list skill links in workflows.md.
12. Run `efk watch`.

Mapping rules:

| Input | Rule |
| :-- | :-- |
| Approval | chat approval |
| Pull mode | use pull mode workers |
| Budgets | `wall_sec: 1800`, `claim_ttl_sec: 3600`, `max_active_runs: 2` |
| Check | save `efk guide --check-template` output to `checks/check-nonempty.ts` unchanged, and set checks to exactly `{ id: artifact-nonempty, kind: script, command: "bun .factory/checks/check-nonempty.ts", timeout_sec: 20, file: checks/check-nonempty.ts }` |
| More than 3 workflows | group similar workflows into at most 3 producer roles (or raise `limits.max_producers` up to 12); ask only if grouping is unclear |
| Chat-only app | list skill links in workflows.md (the user approves role prompts later in their own terminal) |

## 6) Files path

Create only `workflows.md` for download. Do not create other files.

Then say: “Open a desktop coding agent (Codex or Claude Code), share START-HERE.md, and continue from the Build section.”

## Appendix: CLI reference (generated)

<!-- BEGIN GENERATED REFERENCE -->
## CLI reference

All mutation retries should reuse the same `--op-id`; duplicate operations are treated as success.

### Commands
### guide
- Usage: `efk guide`
- Flags: --reference, --draft-template, --check-template, --plan-template
- JSON output: Markdown text
- Supports --op-id: no

### validate
- Usage: `efk validate <draft>`
- Flags: (none)
- JSON output: {"ok":true}
- Supports --op-id: no

### init
- Usage: `efk init (--from <draft> | --example <name>)`
- Flags: (none)
- JSON output: {"ok":true}
- Supports --op-id: yes

### apply
- Usage: `efk apply <draft>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {"changes":{...},"confirm":"..."} or {"ok":true}
- Supports --op-id: yes

### import-workflows
- Usage: `efk import-workflows <workflows.md>`
- Flags: (none)
- JSON output: {"ok":true,"imported":N,"duplicate":N,"incomplete":[{id,missing}]}
- Supports --op-id: yes

### workflows
- Usage: `efk workflows gaps [<id>]`
- Flags: --json
- JSON output: [{id,only_stated,only_observed,order_differs}] (read-only)
- Supports --op-id: no

### plan
- Usage: `efk plan add <file>`
- Flags: (none)
- JSON output: {"plan_id":"p1"}
- Supports --op-id: yes

### plan
- Usage: `efk plan review <plan_id>`
- Flags: --allow-unknown-author
- JSON output: {plan_id,plan_sha256,verdict,reviewer_model,blockers,notes,review_path,capsule}
- Supports --op-id: yes

### approve
- Usage: `efk approve <plan>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {"ok":true}
- Supports --op-id: yes

### reject
- Usage: `efk reject <plan_id|run_id>`
- Flags: --reason <text>, --by-chat, --quote <text>, --confirm <token>
- JSON output: {"ok":true}
- Supports --op-id: yes

### pending
- Usage: `efk pending`
- Flags: --json
- JSON output: {items:[{kind,id,summary,confirm,command}]} (read-only)
- Supports --op-id: no

### skills
- Usage: `efk skills suggest [--role <id>] [--query <text>] [--candidate skills.sh:o/r/name ...] [--wide]`
- Flags: --json
- JSON output: text list or {suggestions:[{for,skills:[...]}]}
- Supports --op-id: no

### skills
- Usage: `efk skills audit <source>`
- Flags: (none)
- JSON output: {ok,source,sha,skill_dir_sha256,verdict,reasons}
- Supports --op-id: yes

### skills
- Usage: `efk skills show <source>`
- Flags: (none)
- JSON output: warning header + SKILL.md
- Supports --op-id: no

### skills
- Usage: `efk skills ref <source> --role <id> [--note <text>]`
- Flags: (none)
- JSON output: {ok:true,source,sha,url}
- Supports --op-id: yes

### skills
- Usage: `efk skills unref <source> --role <id>`
- Flags: (none)
- JSON output: {ok:true}
- Supports --op-id: yes

### skills
- Usage: `efk skills list`
- Flags: (none)
- JSON output: {roles:{approved_sha256,references[{source,sha,tier,audit_verdict,...}]}}
- Supports --op-id: no

### roles
- Usage: `efk roles diff <id>`
- Flags: (none)
- JSON output: unified diff text
- Supports --op-id: no

### roles
- Usage: `efk roles approve <id>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {ok:true}
- Supports --op-id: yes

### workflows
- Usage: `efk workflows diff <id>`
- Flags: (none)
- JSON output: unified diff text
- Supports --op-id: no

### workflows
- Usage: `efk workflows approve <id>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {ok:true}
- Supports --op-id: yes

### next
- Usage: `efk next --role <role>`
- Flags: --json
- JSON output: {task,run_id,...}
- Supports --op-id: yes

### submit
- Usage: `efk submit <run>`
- Flags: (none)
- JSON output: {"ok":true}
- Supports --op-id: yes

### verify
- Usage: `efk verify <run> --verdict <file>`
- Flags: (none)
- JSON output: {"pass":true|false}
- Supports --op-id: yes

### release
- Usage: `efk release <run>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {"ok":true}
- Supports --op-id: yes

### board
- Usage: `efk board`
- Flags: (none)
- JSON output: {state_version,plans,tasks}
- Supports --op-id: yes

### resume
- Usage: `efk resume`
- Flags: (none)
- JSON output: {state_version,plans,tasks}
- Supports --op-id: no

### stats
- Usage: `efk stats`
- Flags: --history
- JSON output: stats JSON
- Supports --op-id: no

### history
- Usage: `efk history`
- Flags: --task <id>, --plan <id>, --json
- JSON output: rows JSON or text
- Supports --op-id: no

### audit
- Usage: `efk audit`
- Flags: (none)
- JSON output: findings JSON
- Supports --op-id: no

### introspect
- Usage: `efk introspect`
- Flags: --since <ISO>, --all
- JSON output: metrics JSON (read-only)
- Supports --op-id: no

### improve
- Usage: `efk improve`
- Flags: --since <ISO>, --all
- JSON output: draft plan path in .factory/proposals/ (never approves)
- Supports --op-id: no

### migrate
- Usage: `efk migrate`
- Flags: (none)
- JSON output: {ok:true,...}
- Supports --op-id: yes

### unblock
- Usage: `efk unblock <task_id>`
- Flags: --by-chat, --quote <text>, --confirm <token>
- JSON output: {"ok":true}
- Supports --op-id: yes

### unlock
- Usage: `efk unlock --force`
- Flags: --by-chat, --quote <text>
- JSON output: {"ok":true,...}
- Supports --op-id: yes

### watch
- Usage: `efk watch`
- Flags: --port <n>, --once
- JSON output: view text with --once
- Supports --op-id: no

### run-loop
- Usage: `efk run-loop --role <role>`
- Flags: --once
- JSON output: {"runs":[...]}
- Supports --op-id: no

### doctor
- Usage: `efk doctor`
- Flags: --canary, --adapter <name>, --json
- JSON output: text or {skills_audit,findings[,canary,adapter,nonce]}
- Supports --op-id: no

### exec
- Usage: `efk exec <file> [args...]`
- Flags: (none)
- JSON output: script stdout
- Supports --op-id: no

### daemon
- Usage: `efk daemon`
- Flags: --once, --interval <sec>
- JSON output: {ok:true}
- Supports --op-id: no

### daemon
- Usage: `efk daemon status`
- Flags: (none)
- JSON output: {pid,running,started_at,last_tick_at,ticks,last_tick}
- Supports --op-id: no

### render
- Usage: `efk render`
- Flags: (none)
- JSON output: {"ok":true}
- Supports --op-id: yes

### Error codes and remediation
- `ACTOR_INVALID`: Set EFK_ACTOR to `agent:<id>` or `human:<id>` and retry.
- `ADAPTER_INVALID`: Fix the adapter entry and run `efk validate` again.
- `ADAPTER_UNKNOWN`: Use an adapter name that exists under `adapters:`.
- `AGENTS_MD_NOT_GENERATED`: Run `efk render` to regenerate AGENTS.md.
- `ALREADY_INITIALIZED`: Run `efk apply <draft>` to update configuration, or delete `.factory/` deliberately if you want to start over.
- `APPLY_BUSY`: Wait for active tasks to complete or drain them before applying config changes.
- `APPROVAL_CHALLENGE_FAILED`: Ask for approval again and type the exact challenge phrase.
- `APPROVAL_CHAT_DISABLED`: This factory uses terminal approval. Remove `--by-chat`.
- `APPROVAL_CONFIRM_REQUIRED`: Run `efk pending --json` and pass the item's `--confirm <token>`.
- `APPROVAL_FROM_WORKER`: Run approval from a user terminal/chat, not from a worker run.
- `APPROVAL_INVALID`: Set `approval` to `tty` or `chat`.
- `APPROVAL_QUOTE_REQUIRED`: Pass `--quote "<user words>"` when using `--by-chat`.
- `APPROVAL_REFUSED`: Use chat approval (`--by-chat --quote ...`) when enabled, or run in a human terminal with `EFK_ACTOR=human:<you>`.
- `APPROVAL_REQUIRES_TTY`: Run the command in a real terminal session.
- `APPROVAL_STALE`: The item changed since it was shown. Re-run `efk pending --json`, show the human the new summary, and ask again.
- `BASE_NOT_MAIN`: Retarget the PR to main and retry release.
- `BOARD_LOCKED`: Wait and retry, or run `efk unlock --force` if you are sure no worker is active.
- `CANARY_FAILED`: Fix adapter credentials/config and rerun `efk doctor --canary`.
- `CANARY_NO_ADAPTER`: Provide `--adapter <name>` for canary checks.
- `CAP_MISSING`: Re-claim the task to regenerate the capsule.
- `CHECK_TIMEOUT`: Increase check timeout_sec or speed up check commands.
- `CLAIM_EXPIRED`: Retry the run; the previous claim timed out.
- `CONFIG_INVALID`: Fix `.factory/efk.yaml` and retry.
- `DAEMON_RUNNING`: Wait for the active daemon to finish, or kill its pid and remove `.factory/daemon.pid`.
- `DRAFT_INVALID`: Fix the draft file and rerun `efk validate`.
- `ENV_ALLOW_INVALID`: List environment variable names only, never values.
- `EVENT_LOG_CORRUPT`: Restore `.factory/events.jsonl` from history.
- `EXAMPLE_DEST_EXISTS`: Run in an empty directory or remove conflicting files.
- `EXAMPLE_NOT_FOUND`: Use `efk init --example` with one of the listed names.
- `EXEC_FAILED`: Fix the script or command and retry.
- `FOUNDER_REQUIRED`: Founder approval is required before this run can continue.
- `GH_UNAVAILABLE`: Run `gh auth login` and retry.
- `HISTORY_INDEX_INVALID`: Fix `factory/history/index.txt` format and paths.
- `INDEX_TOO_LONG`: Shorten FACTORY.md in the draft.
- `INVALID_STATE`: Run `efk board`/`efk resume` and continue from current state.
- `LOCK_FORCED`: Lock was force-unlocked by user action.
- `LOCK_HELD_LOCALLY`: Wait for the active process to finish, then retry.
- `LOCK_RECOVERED`: A stale lock was recovered automatically.
- `LOG_NEEDS_MIGRATE`: Run `efk migrate` once, then retry.
- `MAX_ACTIVE_RUNS`: Wait for active runs to finish or raise max_active_runs.
- `MERGE_CONFLICT`: The task was requeued to rebuild on the new main.
- `MERGED_UNVERIFIED_HEAD`: Re-run verify against the merged head commit.
- `NO_DETERMINISTIC_CHECK`: Add at least one script check.
- `NO_PRODUCER`: Define at least one PRODUCE role.
- `NO_RELEASER`: Define at least one RELEASE role.
- `NO_VERIFIER`: Define at least one VERIFY role.
- `NOT_INITIALIZED`: Run `efk init --from <draft>` first.
- `PLAN_CHANGED_SINCE_APPROVAL`: Re-approve the plan and retry.
- `PLAN_HAS_SECRET`: Remove secret values from the plan.
- `PLAN_INVALID`: Fix plan YAML and rerun the command.
- `PLAN_NOT_APPROVED`: Run `efk approve <plan_id>` first.
- `PLAN_NOT_FOUND`: Use an existing plan id.
- `PLAN_NOT_REVIEWED`: Run `efk plan review <plan_id>` and ensure it passes before approval.
- `PLAN_REVIEW_NOT_INDEPENDENT`: Use a reviewer adapter with a different known model family than the plan author (or pass --allow-unknown-author when allowed).
- `PLAN_ROLE_COUNT`: Define exactly one PLAN role.
- `PORT_IN_USE`: Pick another port with `--port`.
- `PRODUCERS_GT_3`: Merge roles, or raise limits.max_producers (max 12).
- `PROPOSAL_EXISTS`: Wait a minute or delete the old proposal in .factory/proposals/.
- `RELEASE_HOOK_FAILED`: Fix the release hook, then run `efk pending --json` and `efk unblock <task_id>` with its `--confirm` token.
- `RESULT_INVALID`: Write `.factory/runs/<run>/result.json` with valid shape and paths.
- `REVIEW_FAILED_TWICE`: A human/founder must run `efk unblock <task_id>` (chat or terminal approval) before retrying this workflow.
- `REVIEW_INVALID`: Fix verifier output format and resubmit verification.
- `REVIEW_TIMEOUT`: Increase timeout or speed up verifier checks.
- `ROLE_DUPLICATE`: Use unique role ids.
- `ROLE_INVALID`: Fix role fields and retry.
- `ROLE_NOT_PULLABLE`: Use a pull-mode role for this command.
- `ROLE_NOT_RUNNABLE`: Use a run-mode role for this command.
- `ROLE_PROMPT_REJECTED`: Remove unsafe content from the role prompt and retry.
- `ROLE_PROMPT_UNAPPROVED`: Run `efk roles diff <id>`, then approve via `efk pending --json` (chat) or `efk roles approve <id>` (terminal).
- `ROLE_STAGE_INVALID`: Use PLAN, PRODUCE, VERIFY, or RELEASE.
- `ROLE_TOO_LONG`: Shorten the role instructions.
- `ROLE_UNKNOWN`: Use `--role` with a configured role id.
- `RUN_NOT_FOUND`: Use an existing run id.
- `SKILL_AMBIGUOUS`: Use a full owner/repo/<dir> source path.
- `SKILL_AUDIT_FAILED`: Audit the skill output and pick a safer source.
- `SKILL_AUDIT_UNAVAILABLE`: Set skills.audit_cmd in efk.yaml, then retry.
- `SKILL_NOT_AUDITED`: Run `efk skills audit <source>` and retry.
- `SKILL_NOT_FOUND`: Check the source path or skill id and retry.
- `SKILL_REJECTED`: Pick a safer skill source.
- `SKILLS_CONFIG_INVALID`: Fix the skills config in efk.yaml and retry.
- `STATE_VERSION_CONFLICT`: Read latest board state and retry with a new `--op-id`.
- `TAMPER_DETECTED`: Do not edit contract files after claim; re-claim and resubmit.
- `TIER_RULE_INVALID`: Fix each tier rule to include match and min_tier.
- `USAGE`: Run `efk --help` for command usage.
- `WATCH_ERROR`: Check watch server logs and retry.
- `WORKFLOW_INVALID`: Fix `workflows.md` format and retry.
- `WORKFLOW_PII`: Remove private details (email, phone, tokens, street addresses) and retry.
- `WORKFLOW_UNAPPROVED`: Run `efk workflows diff <id>`, then approve via `efk pending --json` (chat) or `efk workflows approve <id>` (terminal).
- `YAML_INVALID`: Fix YAML syntax and retry.

### Approval rules
- Approval words must come from the user.
- Human-decision verbs: `apply <draft>`, `approve <plan>`, `reject <plan_id|run_id>`, `roles approve <id>`, `workflows approve <id>`, `release <run>`, `unblock <task_id>`, `unlock --force`.
- `--by-chat` is only for factories set to chat approval.
- In chat mode, run `efk pending --json`, show the human each item's summary (plan summaries include review notes after independent plan review passes), then run its `command` with `--quote` set to the human's exact words and `--confirm <token>` (required; `APPROVAL_STALE` means re-show and re-ask).
- Workers never perform chat approvals.
<!-- END GENERATED REFERENCE -->
