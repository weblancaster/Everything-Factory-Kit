# Reference

`efk <verb> [args] [flags]`. Every verb takes `--dir D` (factory state dir, default `.factory`;
`EFK_DIR` overrides). Output is JSON on stdout; errors are `{"error_code","message","remediation"}`
JSON on stderr. Exit 75 = `BOARD_LOCKED`, 2 = usage.

## Setup

| Verb | What it does |
| :-- | :-- |
| `init [--test CMD] [--from-intent FILE]` | Compile `.factory/efk.yaml` from an intent (default: the sdlc pack): harnesses detected on PATH → `planner` + `engineer` + a `reviewer` that `checks: engineer` with another model family; gates from Makefile targets (lint/test/build/e2e), else package.json scripts, else go.mod/Cargo.toml; `sdlc.repos` from a github.com origin (https or ssh). Only installed packs compile (`PACK_NOT_AVAILABLE` names the pack + milestone). Adds `.gitignore` lines. Refuses if `.factory/efk.yaml` exists. |
| `reset [--keep-log] [--force] [--confirm T [--quote Q]]` | Wipe factory state (board, events, runs, task worktrees, local `efk/*` branches, daemon service); keeps `.factory/efk.yaml` and `intent.yaml`; removes the applied settings, so run `efk apply` again (`--keep-log` keeps the log and applied settings). Without `--confirm`: dry run listing every action + token. Human-only, from the repo root (`TEARDOWN_NOT_ROOT`); stops the daemon service first, then refuses while another daemon runs (`DAEMON_RUNNING`), or while a task worktree is dirty or an `efk/*` branch has unpushed commits (`TEARDOWN_DIRTY`, override with `--force` in the preview). Remote branches/PRs untouched. If you renamed the folder, run `efk daemon status` first (the service is named after the folder and factory id). |
| `uninstall [--force] [--confirm T [--quote Q]]` | Like `reset`, but also deletes `.factory/` and strips EFK's own `.gitignore` block. Only worktrees on `efk/*` branches are removed; `.worktrees/` itself goes only if nothing else is in it. A branch whose unpushed state can't be checked (e.g. base branch missing) counts as unpushed. `--dir` must hold `efk.yaml` and can't be the repo root. Leaves the `efk` binary (`~/.local/bin/efk`) in place. |
| `ask "<request>" [--id ID]` / `ask --file <path\|-> [--id ID]` | Queue a planning task for the `PLAN` role. `--file` reads the request from a file or stdin (`-`): at most 64 KB of UTF-8, not blank (`ASK_INVALID` / `USAGE`); it cannot be combined with the positional request. The plan id is `--id`, else the slug of the request, else `request-<first 8 hex of sha256>` when the request has no ASCII letters or digits (asking the same text again is `PLAN_EXISTS`). Works on a factory with no plans; needs an applied config (`CONFIG_NOT_APPLIED`) and a role with `stage: PLAN` (`PLAN_ROLE_MISSING`). The daemon runs the planner in the repo root; the `plan.md` it writes to its artifacts dir becomes a **draft** plan (`plan_added`). Nothing runs until a human runs `efk plan approve`. With a `PLAN_REVIEW` role the draft also gets a `<plan>.plan-review` task (PASS leaves it `reviewed` for the human). |
| `plan check-review <review.json> [--plan <id>]` | Read-only self-check for a plan reviewer: validates the file with the same rules as ingest and prints `{"ok":true,...}` or the `PLAN_REVIEW_INVALID` error ingest would record. `--plan` defaults to the plan of the run in `EFK_RUN_ID` (or of the run dir the file is in). The review capsule names the absolute review.json path and this command. Ingest also takes `review.json` from `runs/<run>/artifacts/` or `runs/<run>/` (logged as `review_relocated`); other names are never read, and `PLAN_REVIEW_MISSING` lists the files found. A retried review capsule states the previous `error_code: reason`. |
| `plan approve <id> --confirm T [--quote Q \| --via app]` / `plan reject <id>` | Human decision on a draft plan (listed in `efk pending` as `plan:<id>`, or `plan-blocked:<id>` with no token when its review is BLOCK). With a PLAN_REVIEW role, approval needs a PASS review at the current plan sha, else `REVIEW_NOT_PASSED`; no override. Approval records `plan_approved` and queues the tasks. Workers get `WORKER_FORBIDDEN`. |
| `improve list \| propose <spec.json> \| run [<id>] \| promote <id> --confirm T \| revert <id>` | Improve loop. A candidate (`{"role","prompt","skills"}` only) changes one role's prompt and skills. `run` replays up to `improve.shadow_tasks` recorded tasks of that role in throwaway worktrees with the incumbent and the candidate (same harness), runs the gates on each, and has the reviewer pick A or B blind (`eval_recorded` per task). With ≥ `improve.min_wins` wins, more wins than losses, and no more gate failures, it records `candidate_promoted` (auto when `improve.auto_promote`; otherwise listed in `efk pending`). `run` also proposes an interview question for any `blocked_human` reason seen twice; questions always need a human yes. `revert` records `candidate_reverted` and restores the previous candidate. Promotions never change efk.yaml or the applied config. |
| `interview start \| next [--json] \| answer <id> "<text>" \| show \| done` | Deterministic intent interview your agent drives: `next` returns the next question (generic, then each chosen pack's set, then ambiguity follow-ups); `answer` records the human's words; `done` writes `.factory/intent.yaml` and records `intent_recorded`. |
| `interview clarify --prompt` / `interview clarify <file\|->` | Optional planner-LLM ambiguity pass: print its prompt, then ingest its reply. Only `{"questions":[{"text","why"}]}` is accepted; it can add questions, never config or intent fields. |
| `install-self [--to DIR] [--skills auto\|none\|ID,...] [--json]` | Copy the running binary to `~/.local/bin/efk` (atomic, 0755). Reports `"replaced"` when it overwrote an older install (e.g. a TypeScript-era symlink). Also installs the `efk` agent skill into each harness skills dir (`auto`: the detected harness plus every harness found on PATH or by its home dir; `none` skips); results under `"skills"`. Runs `upgrade check` first: a `refuse` or `error` factory aborts with `UPGRADE_BLOCKED` before anything is written; `missing` factories (or an unreadable registry) are listed under `"warnings"`. Skill failures never change the exit code. `--json` is accepted for the desktop app (output is always JSON); the app runs its bundled efk with `--to ~/.efk/bin` (Windows: `%LOCALAPPDATA%\\efk\\bin`) and then runs that binary. |
| `upgrade check [--json]` | Check every registered factory against this binary before it takes over (read-only). Per factory: `ok`; `refuse` (event log newer than this efk, `FORMAT_NEWER`, or older with no migration step, `FORMAT_OLDER_UNSUPPORTED`); `missing` (path gone, a warning); `error` (efk.yaml or event log unreadable). Only the event log is versioned; `snapshot.json` is a cache that is rebuilt. `--json` prints `{status: ok\|warn\|fail, registry_error: null\|{code,message}, factories:[{id,path,verdict,detail}]}`; an unreadable registry gives status `fail`, `registry_error` set and `factories: []`. Exit 0 for ok/warn, 1 for fail. |
| `ui install <dist/ui-VERSION.tar> [--json]` | Verify a locally built desktop UI bundle (`make desktop-ui-bundle`) and install it to the app-support `ui/<version>/`. Versions are `<MAJOR.MINOR.PATCH>-ui.<UTC yyyymmddhhmmss>` and `min_shell` is `MAJOR.MINOR.PATCH`; anything else is `UI_BUNDLE_INVALID` and nothing is written. Writes `ui-state/<version>.install.json` (`installed_at`, RFC 3339), then keeps the 3 highest versions (MAJOR, MINOR, PATCH, then timestamp, numerically; mtimes are never used) and removes the pruned versions' `ui-state/` files. No network. |
| `skills list \| install [--harness auto\|ID,...]` | `list`: shipped skills and, per harness, its skills dir and whether `efk` is installed. `install`: (re)install the skills; a folder EFK did not install is refused (`SKILL_INSTALL_FAILED`). |
| `config check \| show [--effective] [--sources] \| diff \| docs \| at <run_id>` | Inspect config; `docs` prints [reference-config.md](reference-config.md). |
| `config schema --json` | Machine-readable key list for editors: `{file, file_sha256, yaml, valid, error?, keys:[{key, template, type, enum?, items?, min?, max?, default?, class, description, pattern?, editable, approval?, value?}]}`. One row per docs key plus one per existing role/effect, with `roles.<id>.model` classed for that role. `file_sha256` is the sha256 of the raw `.factory/efk.yaml` bytes read in the same call (`yaml` is those bytes); pass it to `config set --expect-sha`. `gates`/`effects`/`policies`/`release`/`sdlc.check_fallbacks` are `editable:false` (read-only in v1). Writes nothing. |
| `config set [--expect-sha S] [--dry-run] (<key> <value>... \| --yaml -)` | Writes `<dir>/efk.yaml` only (never the applied baseline or `~/.config/efk`; `--config`/`--set` are `USAGE`). Values are coerced by the schema type (integer, `true`/`false`, string; lists as `a, b` or `[a, b]`). Keys are patched in place: only the value's bytes change, comments and formatting stay; a missing key is inserted under its parent. Flow-style parents, anchors/aliases and multi-line values are refused (`CONFIG_UNSUPPORTED_YAML`); `--yaml -` replaces the whole file with stdin (max 1 MB) verbatim. The result must pass `config check` (`CONFIG_INVALID`, file unchanged). Holds `efk.yaml.lock`, compares `--expect-sha` and re-checks the sha just before an atomic rename (`CONFIG_CONFLICT`). New safety changes are refused while an apply is pending (`CONFIG_APPLY_PENDING`). Prints `{written, dry_run, file, file_sha256, from_sha256, diff:[{key,from,to,class}], operational, safety, pending?, apply_token?}`; `--dry-run` writes nothing and reports problems as `error`. Operational keys take effect at the next run; safety keys only after `efk apply`. |
| `pending` | Everything waiting on the human, each with a `token` and the exact command. Effect items also carry `task_id` (the task the effect belongs to; empty if none). |
| `apply [--confirm <token> [--quote "<words>" \| --via app]]` | Apply `.factory/efk.yaml`. Without `--confirm`: preview only (`"applied":false`, the token, and the next command). Human-only: needs a TTY, or `--quote` of the human's words. |
| `approve effect:<id> --confirm <token> [--quote Q \| --via app]` | Approve a proposed effect (REVIEWED/HUMAN tier). Agents use `--justify` where policy allows self-approval. |
| `approvals [--self]` | Approval history. |
| `killswitch on [--reason R] \| off --confirm <token> [--quote Q \| --via app]` | Deny every irreversible/financial effect. |

Approval channel `--via app` (on `plan approve`, `apply`, `approve effect:`, `killswitch off`): the desktop app's yes, given after its modal showed the human the item. It needs no TTY and takes no `--quote` (`USAGE` if both), is refused from a worker run (`APPROVAL_FROM_WORKER`), still needs the current `--confirm` token (`APPROVAL_STALE` otherwise), and records `approved_via: "app"` with no quote.

## Work

| Verb | What it does |
| :-- | :-- |
| `plan add <file.md\|file.yaml>` / `plan show <id>` | Add a plan (one `## <task-id>: title` heading per task, or YAML `{id, tier, tasks:[{id, role, description}]}`). Adding it approves it and queues `<plan>.<task>`, unless a role has `stage: PLAN_REVIEW`: then the plan stays a draft and `<plan>.plan-review` is queued; on PASS the plan is approved (`approved_via plan_review`) and its tasks queued, on BLOCK it waits in `efk pending` with the blockers. Re-adding the id of a draft or reviewed plan revises it in place (`plan_revised`, `revision` 2, 3, ...): every blocker of the last review must be answered by a `- <id>: FIX\|CONTEST <note>` line before the first task, the old review is kept as `prior_review`, the review runs again, and old approval tokens stop working. `efk task add` and `efk ask` are never gated. A task may list `depends_on: [<task>, <plan>.<task>]` (YAML list, or a `depends_on: a, b` line under the heading): it is not claimed until each dependency is `released` (merged), is built from `origin/<the base the dependencies merged into>` and opens its PR against it; cycles, self-dependencies and unknown same-plan ids are `PLAN_INVALID`; cross-plan dependencies must already be on the board and be PRODUCE tasks. Cancelling a dependency moves queued dependents to `blocked_human` (`DEPENDENCY_CANCELLED`); they cannot be unblocked, only cancelled and re-planned. `plan show` lists `dependencies` with `waiting_on`. `plan show` also prints `title` (the markdown `# Title` line; empty when the plan has none). It adds `notes` (the review's non-blocker findings) when there are any, and `revision` when the plan was revised. |
| `task add <id> "<description>" [--role R]` | One-task plan. |
| `task show <task>` / `task log <task> [--run R]` | Read-only (honour `--dir`; unknown task `TASK_NOT_FOUND`). `show` prints `{id, status, attempt, last_error, runs:[{run_id, started_at (RFC 3339 UTC), outcome, gate_cached?}]}`, oldest run first; `gate_cached` (gate → source run id) appears only when that run's `verified_pass` answered gates from the gate cache. Each run also carries `model`, `model_source`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `price_table`, `usage_source` copied from its `run_usage` event (all absent when the run has none; `cost_usd` 0 and null/absent differ); `run_usage` never changes `outcome`. When the task belongs to a stored plan, `show` also prints `plan: {id, title, status, tier, context, review?, tasks: {<task>: status}, task_list: [{id, role, description, depends_on}]}` (absent otherwise). `log` prints `{run_id, worker_log, result, truncated}` for the latest run, or `--run R` (a run of that task, else `RUN_NOT_FOUND`): `worker_log` is the last 256 KB of `.factory/runs/<run>/worker.log`, `truncated` is true when cut; `result` is that run's `result.json` or null. Gate logs are not included. |
| `routine add <file\|->` / `routine edit <id> <file\|->` | A routine is a recurring plan: a file `{id, schedule, timezone?, tier, tasks}` (YAML or JSON, at most 64 KB, `-` reads stdin). `schedule` is 5-field cron evaluated in `timezone`, an IANA name; omitted, it is this machine's zone (`$TZ`, else the `/etc/localtime` link, else `UTC`), never `Local`. Task roles must be PRODUCE roles (or have no stage) of the applied config; `depends_on` may name only tasks of the same routine. `add` and `edit` write a draft only (events `routine_added` / `routine_edited`); it never fires until a human approves it. `edit` keeps run history (`last_due_unix`, `last_plan_id`). Humans only (`WORKER_FORBIDDEN`). |
| `routine approve <id> --confirm T [--quote Q \| --via app]` / `routine resume <id> --confirm T [...]` | A human's yes on a draft (approve) or paused (resume) routine; the token is in `efk pending` (`routine:<id>`, listing tier and task count) and binds the file, status and latest routine event. The first firing is the first slot after the approval. Approve once: every firing then queues its plan (`approved_via routine`, not autonomous) with no further yes and no plan review; releases follow the routine's tier. |
| `routine pause <id>` | Stop an approved routine from firing. Workers may pause. |
| `routine list --json` / `routine show <id> --json` / `routine preview --schedule S [--timezone Z] --json` | `list`: `[{id, status, schedule, timezone, tier, task_count, next_unix, last_due_unix, last_plan_id, last_run_status, last_skip_reason}]` by id (`last_run_status` running / blocked / released / cancelled from the last plan's tasks, else null). `show` adds `tasks`. `preview` prints `{text, next: [3 RFC3339 UTC]}`. A firing is skipped, with `previous run active`, while any task of the last plan is not released, cancelled or blocked_human; missed slots collapse to the latest one. |
| `daemon [--once] [--interval 30s]` | Drive every task one step per tick: queued → worktree + `next`; submitted → `verify`; failed → `requeue`; passed → `release`. Routines due now fire first (plan, tasks, then `schedule_fired`, one write each, crash-safe). A claim refused with `DISK_LOW` is retried on later ticks (never skipped, no restart needed); the log carries at most one `DISK_LOW` line per task per 10 minutes and one `disk_ok` line when a refused task is finally claimed. The daemon approves nothing except firings of a routine a human approved. One per factory. A retried task's worktree first merges any commits pushed to its own `efk/<task>` branch on origin (logged `branch_synced`; a conflict logs `branch_sync_conflict`). A retried task's existing worktree first merges the latest `origin/<base>` (applied `sdlc.base_branches[0]`, or the dependencies' base) into its branch: fast-forward or merge commit, never a rebase or force-push; a dirty worktree or a conflict skips the merge (logged `base_sync_skipped` / `base_sync_conflict`) and the worker still runs. |
| `daemon install [--efk-bin PATH] \| uninstall \| status` | Run the daemon as a launchd agent / systemd user unit, as you. `install` registers the factory in the per-user registry (see `factories`) after the service loads; `--efk-bin` (absolute, executable) is the binary the service runs (default: this one; the desktop app passes its installed efk). The service is `dev.efk.daemon.<folder-slug>-<id-hash>` (the 8 hex chars of the registry id, a hash of the repo's real path), so same-named folders get distinct services; moving the repo changes the name, so uninstall first. `status` prints `{installed, file, label, running, service:{installed}, legacy:[{label,file}]}`; `legacy` lists older services for this factory (`io.everythingfactory.efk-<id>`, or `dev.efk.daemon.<folder-slug>` when its file runs this factory dir), which `install` stops and removes once the new service loads (reported as `migrated`; a failed load keeps them) and `uninstall` removes too; `running` probes `.factory/locks/daemon.lock` without creating it. |
| `factories [--json] \| forget <id> \| reassign-port <id>` | The per-user factory registry the desktop app lists: `$EFK_FACTORIES`, else next to `$EFK_USER_CONFIG`, else `$XDG_CONFIG_HOME/efk/factories.json`, else `~/.config/efk/factories.json` (`{version:1,factories:[{id,name,root,watch_port,created_at,updated_at}]}`, id `efk-` + sha256(real root)[:8], same file and lock as the TypeScript efk). `--json` prints `{factories_path, factories:[entry + running, missing, valid]}` (valid: an existing dir you own with `.factory/`) and writes nothing. `forget` prints `{ok:true}` and refuses while the factory's daemon service is installed (`DAEMON_INSTALLED`); `reassign-port` prints `{ok,id,watch_port}` with a free port ≥4747 other than the current one. Bad file: `REGISTRY_CORRUPT`; unknown id: `FACTORY_UNKNOWN`. |
| `next --role R [--task T] [--workspace W] [--settle]` | Claim a task and run the role's harness with a capsule. |
| `submit` | (worker) Record `result.json` for the current run (`EFK_WORKER_TOKEN`). |
| `verify <task>` | Run `gates.commands` on the task's workspace. |
| `requeue \| unblock \| cancel <task> [--expect-status S]` | Task transitions. With `--expect-status S` the verb refuses with `STATUS_CHANGED` (nothing written) unless the task is still `S`; the desktop app sends the status its dialog showed. |
| `release <task> [--confirm <token>]` | Push + open PR (`gh.pr_create`) if needed, then `git.merge_pr` at its tier. |
| `cost [--plan P] [--since S] [--by task|plan|role|model] [--json]` | Read-only estimated spend from `run_usage` events (stored `cost_usd` summed as recorded, never repriced; unpriced runs excluded from sums, counted in `unpriced_runs`). `--since` is `YYYY-MM-DD` (local midnight, inclusive) or `<n>d`/`<n>h` back from now; anything else (incl. `--to`) is `USAGE`; default all time; the window end is now, exclusive. A run (task_id, run_id) is windowed by its first terminal-or-`run_usage` event; claimed-only runs are excluded. `--by` default `plan`; rows sort by cost desc then key. `--json`: `{from, to, by, price_tables, total, rows}` with `from` null without `--since`, RFC 3339 local offset otherwise; total and rows carry `cost_usd`, the four token sums, `runs` (has run_usage), `unpriced_runs`, `usage_runs` (source harness/result) and `total_runs` (terminal or run_usage). Human output prints `$0.123456 est.` and `usage recorded for u/t runs`. |
| `overview --json [--now RFC3339]` | Read-only pipeline summary for the desktop app: 6 stages (planning, queued, building, verifying, passed, released), 4 off-path buckets (needs_you, retrying, blocked, cancelled) with full `count`/`task_count` and ≤20 newest-first `items` (`{id, kind, title, status, since}`; a `plan-blocked` item also carries `blockers`, the review blocker count; a task item, and an effect item whose task has a plan, carries `plan_id`), 7-day metrics with daily series, ≤10 `recent` tasks (with PR number) and the daemon service status of the factory's repo, and `cost: {today, week}` (each `{usd, priced_runs, unpriced_runs, usage_runs, total_runs, price_tables}`; `today` = runs whose first terminal-or-`run_usage` event is at/after local midnight, `week` = within 7×24 h of now; `usd` is null and `price_tables` `[]` when no run in the window is priced). Reads one coherent board snapshot, writes nothing. Task, plan and effect `activity` entries carry `plan_id` when one resolves (the event's plan, else its task's, else its effect's task's); `plans: {<id>: {title, status}}` lists every plan so referenced (omitted when none). `--now` is for tests only. A dir without `efk.yaml` fails `NOT_A_FACTORY`. |
| `diagnostics [--dir D]` | Read-only health check; writes nothing under `.factory` and prints no env values or tokens. Prints `{status: ok\|warn\|fail, checks:[{id, status, detail, fix}]}` (status = worst row) with ten checks in this order: `config` (loads and is applied; warn: pending apply; fail: does not load), `eventlog` (hash chain verifies, format not newer; fail: broken chain or `FORMAT_NEWER`), `snapshot` (loads, offset within the log, state equals a fold of the log at its own seq; warn: missing, unreadable, malformed or offset past the log, rebuilt on the next efk command; fail: state differs), `daemon` (installed and lock held; warn: not installed; fail: installed, lock not held), `killswitch` (warn when on), `claims` (every claimed task's `runs/<run>/pgid` group is alive, as `sweep` judges it; warn: pgid missing or group gone), `harnesses` (every role harness binary on PATH; fail: missing), `gh` (`gh auth status` exits 0; fail otherwise), `disk` (free under `.factory`: warn < 1 GiB, fail < 100 MiB), `env` (warn when any `HERMES_*` is set; names only). Warn and fail rows carry a `fix` naming a command. Exit 0 unless a check fails, then 1 (the JSON is still on stdout). |
| `board` · `runs --by model` · `sweep` | State views and stale-claim sweep. |
| `effects [--list]` | Registered effect kinds. |
| `discover [--json]` | After `interview done`: recommend official skills (skills.sh), official MCP servers (mcpservers.org) and catalogue items for `.factory/intent.yaml`, by deterministic keyword match (recommendations must match the repo toolchain, or a pack when no toolchain is detected); logs `kit_suggested`. Installs nothing; offline it falls back to the catalogue and lists skipped sources. |
| `kit list \| suggest \| add <id> \| remove <id> \| audit-skill <dir>` | Tool catalogue; effect-gated tools never reach workers. `add skill:<owner>/<repo>/<skill>` vendors an audited official skill into `.factory/kit/skills/` (PRODUCE capsules list it). A skill with audit warnings (scripts, network or secret mentions outside code fences, 64KB-512KB size) exits `SKILL_AUDIT_WARNINGS` listing them with script sha256s until rerun with `--accept-warnings`; the install is pinned by digest and a changed or newly warned skill is dropped from capsules. `audit-skill` prints `warnings`, `scripts`, `digest`; `add mcp:<slug> --command <bin> [--arg a]...` records an official MCP server (not passed to workers); `remove` works for both. |
| `verify-log [--log F]` | Check the event log's hash chain. |
| `import-v2 --from <v2 .factory> --to <dir> [--dry-run]` | Migrate a TypeScript-era factory. |

## GitHub access

No tokens. `gh.pr_create` and `git.merge_pr` run `git push` / `gh` as the user running `efk`
(`gh auth login`). Preflight failure is `GH_AUTH_MISSING`. Workers get no `GH_*` env and an empty
`GH_CONFIG_DIR`. Details and trade-off: [SECURITY.md](../SECURITY.md).

## Error codes

| Code | Remediation |
| :-- | :-- |
| `APPROVAL_CONFIRM_REQUIRED` | Run `efk pending`, show the human the item, and pass its --confirm <token>. |
| `APPROVAL_FROM_WORKER` | Run approval from a human terminal or chat, not from a worker run. |
| `APPROVAL_QUOTE_REQUIRED` | Not at a terminal: pass --quote \"<the human's exact words>\" along with --confirm <token>. |
| `APPROVAL_REQUIRED` | Run `efk pending` and approve the item. |
| `APPROVAL_STALE` | The item changed since it was shown. Re-run `efk pending`, show the human the new item, and ask again. |
| `BASELINE_RED` | The gates fail on the base branch already. Fix main first, then `efk unblock <task>`; or have a human set gates.baseline_red: allow via efk apply. |
| `BASE_NOT_ALLOWED` | Retarget the PR to an allowed base, or add the branch to sdlc.base_branches via efk apply. |
| `BOARD_LOCKED` | Wait and retry; the lock is released automatically when the holder exits. |
| `CHECKS_NOT_GREEN` | Wait for the PR's CI checks to pass (gh pr checks), then run efk release again. |
| `CONFIG_APPLY_PENDING` | Safety changes already wait for approval. Approve them (`efk apply`, then `efk apply --confirm <token>`) or revert them (git checkout .factory/efk.yaml) first; operational keys can still be set. |
| `CONFIG_BASELINE_TAMPERED` | The applied config blob no longer matches its hash. Restore .factory/blobs from backup, or re-run `efk apply` as a human. |
| `CONFIG_CHECKER_NOT_INDEPENDENT` | Give the checker role a model from a different family than the role it checks, then `efk apply`. |
| `CONFIG_CONFLICT` | efk.yaml changed since you loaded it. Reload (`efk config schema --json` for the new file_sha256), re-make the edit and retry; nothing was written. |
| `CONFIG_INVALID` | Fix every listed file:line problem in the config, then run `efk config check`. |
| `CONFIG_KEY_READ_ONLY` | This key (a map, or gates/effects/policies/release) is not set by `efk config set`; edit .factory/efk.yaml by hand or use `--yaml -`, then `efk apply`. |
| `CONFIG_MODEL_IN_COMMAND` | Remove the model from roles.<id>.command and set roles.<id>.model instead. |
| `CONFIG_NOT_APPLIED` | Run `efk apply` to review and apply .factory/efk.yaml first. |
| `CONFIG_NOT_FOUND` | Create .factory/efk.yaml (see docs/reference-config.md) or pass --config <path>. |
| `CONFIG_OVERRIDE_FORBIDDEN` | Only operational keys can be overridden; change safety keys in efk.yaml and run `efk apply`. |
| `CONFIG_UNKNOWN_KEY` | Use a key listed by `efk config docs` (docs/reference-config.md). |
| `CONFIG_UNSUPPORTED_YAML` | The target uses flow style, an anchor/alias or a multi-line value; edit the file by hand or save the whole file with `efk config set --yaml -`. Nothing was written. |
| `DAEMON_RUNNING` | One daemon per factory: stop the other (`efk daemon uninstall` or kill it) or run `efk daemon status`. |
| `DISK_LOW` | Free disk space (old runs/ and artifacts/ dirs, build caches) or lower limits.min_free_disk_mb. |
| `EFFECT_FAILED` | The executor reported an error; read the effect_failed reasons and propose a new effect. |
| `EFFECT_INVALID` | Fix the effect params to match the kind's schema. |
| `EFFECT_IN_FLIGHT` | Another process is executing this effect; wait, or restart the daemon so Recover reconciles it. |
| `EFFECT_SECRET_IN_WORKER_ENV` | Remove the effect secret from roles.<id>.env_allow; only the kernel executor reads it. |
| `EFFECT_UNKNOWN` | Use an effect kind registered by an enabled pack (`efk effects`). |
| `EVENT_LOG_CORRUPT` | Restore .factory/events.jsonl from backup; mutations are refused until it verifies. |
| `EVENT_LOG_TAMPERED` | The hash chain is broken. Run `efk verify-log` to find the first bad seq; restore from backup. |
| `FACTORY_EXISTS` | This repo already has a factory; edit .factory/efk.yaml and run `efk apply` (or remove .factory/ to start over). |
| `GATES_EMPTY` | Add gates.commands (at least one that is green on the base) via efk apply; verify never passes with nothing run. |
| `GATE_FAILED` | Read the gate output in the verify log, fix the change, and resubmit (efk requeue). |
| `GH_AUTH_MISSING` | Run `gh auth login` as the user EFK runs as (the daemon uses the same login); EFK never takes GitHub tokens. |
| `HARNESS_FLAG_UNVERIFIED` | Unset that roles.<role> setting; the harness flag for it has not been verified against the real CLI. |
| `HARNESS_MCP_UNSUPPORTED` | This harness has no per-run MCP flag; use claude-code, codex or pi for roles that need MCP servers. |
| `HARNESS_MODEL_UNKNOWN` | Pick a model this harness can run (e.g. claude-* for claude-code, gpt-*/o* for codex, provider/model for pi and hermes). |
| `HARNESS_UNKNOWN` | Set roles.<id>.harness to one of: antigravity, claude-code, codex, hermes, pi. |
| `HEAD_MOVED` | The PR or workspace head changed after verification (or the tree was dirty): commit everything, requeue the task so the new head is verified, then release again. |
| `ILLEGAL_TRANSITION` | Check the task's status with `efk board`; the verb does not apply from that status. |
| `IMPORT_MAPPING_FAILED` | A v2 event has no legal v3 move; report the seq and event with `--dry-run` output so the mapping can be extended. |
| `IMPORT_SOURCE_INVALID` | Point --from at a v2 .factory dir whose events.jsonl parses with strictly increasing seq (run the v2 `efk doctor` first). |
| `IMPORT_TARGET_NOT_EMPTY` | Pass --to a new or empty dir; import-v2 never writes into an existing factory (re-running the same import is a no-op). |
| `DISCOVER_NO_INTENT` | Run `efk interview start` and finish it with `efk interview done` first; discover reads .factory/intent.yaml. |
| `IMPROVE_CANDIDATE_EXISTS` | The same spec was already proposed; see `efk improve list`. |
| `IMPROVE_CANDIDATE_UNKNOWN` | Check the id with `efk improve list`. |
| `IMPROVE_NOT_PROMOTED` | Only a promoted candidate can be reverted; see `efk improve list`. |
| `IMPROVE_NOT_READY` | Run `efk improve run` until it has improve.min_wins wins, then check `efk pending`. |
| `IMPROVE_NO_REVIEWER` | Add a role with `checks: <role>` (efk init adds `reviewer`) so shadow runs can be judged blind. |
| `IMPROVE_SHADOW_FAILED` | Shadow runs need a git repo with a HEAD commit; check `git worktree list` and retry. |
| `IMPROVE_SPEC_INVALID` | A candidate is JSON with only role, prompt and skills; it can never set models, harnesses, effects, gates or approvals. |
| `INTENT_INVALID` | Fix intent.yaml: known keys only (packs, goals, constraints, never_without_me, success_metrics, cadence, harnesses, pack, clarifications) and at least one pack. |
| `INTERVIEW_ANSWER_INVALID` | Ask the human again; required questions need an answer and choices must match. |
| `INTERVIEW_CLARIFY_INVALID` | The ambiguity pass may only return {"questions":[{"text":"...?","why":"..."}]}; re-run the planner with `efk interview clarify --prompt`. |
| `INTERVIEW_EXISTS` | An interview is already in progress: continue with `efk interview next`, or delete .factory/interview/ to start over. |
| `INTERVIEW_INCOMPLETE` | Keep asking: `efk interview next --json`, then `efk interview answer <id> "<words>"`. |
| `INTERVIEW_NOT_STARTED` | Run `efk interview start` first. |
| `INTERVIEW_QUESTION_UNKNOWN` | Answer the id `efk interview next --json` returned. |
| `JUSTIFICATION_REUSED` | Write a justification specific to this effect; reusing one across effects in a run is refused. |
| `JUSTIFICATION_TOO_SHORT` | Write a longer --justify: what the effect does, why it is needed now, and why it is safe. |
| `KILLSWITCH_NOT_ENGAGED` | Nothing to release; `efk killswitch on` engages it. |
| `KIT_FETCH_FAILED` | Check network access to skills.sh/github.com and that the repo is public, then retry. |
| `KIT_MCP_COMMAND_REQUIRED` | Read the server's install instructions at its url and rerun with `--command <bin> [--arg a]...`. |
| `KIT_NOT_OFFICIAL` | Only skills.sh official owners and mcpservers.org official servers can be installed; run `efk discover`. |
| `KIT_UNKNOWN` | Run `efk kit list` for catalogue ids, or use `skill:<owner>/<repo>/<skillId>` or `mcp:<slug>` from `efk discover`. |
| `MCP_CALL_FAILED` | The MCP server dropped or rejected the call; rerun with the server's own logs. |
| `MCP_CONNECT_FAILED` | Check the kit entry's kernel_mcp command is installed and on PATH, and its OAuth secret is set. |
| `MCP_TOOL_ERROR` | The tool reported an error; read its message and fix the arguments or account state. |
| `NOT_A_FACTORY` | Run from a factory root or pass --dir; create one with `efk init`. |
| `DAEMON_INSTALLED` | Run `efk daemon uninstall` in that factory first. |
| `FACTORY_UNKNOWN` | Run `efk factories --json` to list registered factories. |
| `PORT_IN_USE` | Close some local listeners and retry. |
| `REGISTRY_CORRUPT` | Fix or remove the factory registry file named in the message (~/.config/efk/factories.json by default), then retry. |
| `NOT_INITIALIZED` | Nothing to remove: no factory dir here. Pass --dir if it lives elsewhere. |
| `PACK_NOT_AVAILABLE` | That pack is not built yet; the message names the milestone. Interview again with an installed pack (efk effects lists them). |
| `DEPENDENCY_PENDING` | `efk next --task` was asked for a task whose depends_on tasks are not all released yet. |
| `DEPENDENCY_CANCELLED` | A depends_on task was cancelled; cancel the dependent and re-plan it under a new id. |
| `DEPENDENCY_BASE_MISMATCH` | The dependencies merged into different base branches; re-plan with dependencies that share a base. |
| `DEPENDENCY_BASE_UNKNOWN` | A dependency was released before its base was recorded and several `sdlc.base_branches` are applied; EFK will not guess. |
| `FETCH_FAILED` | `git fetch origin <base>` for a dependent task failed; the daemon retries next tick. |
| `ROUTINE_INVALID` | Fix the routine file: id, schedule, tier, and tasks whose roles are PRODUCE roles of the applied config; `depends_on` may name only tasks of the same routine. |
| `ROUTINE_EXISTS` | Routine ids are unique; change a routine with `efk routine edit <id> <file>`, or pick another id. |
| `ROUTINE_NOT_FOUND` | Run `efk routine list` for the routine ids. |
| `PLAN_EXISTS` | Plan ids are unique; a draft or reviewed plan is revised by `efk plan add` with the same id, an approved or rejected one needs another id (`id:` line or file name). |
| `PLAN_RESPONSES_INCOMPLETE` | Answer every blocker of the previous review, and only those, with a line before the first task: `- <blocker id>: FIX\|CONTEST <note>` (YAML: responses: [{id, action, note}]). See `efk plan show <id>` prior_review. |
| `PLAN_INVALID` | Fix the plan file: one `## [id:] title` heading per task (or YAML {id, tasks: [{id, role, description}]}); roles must exist in the applied config. |
| `PLAN_MISSING` | The planner must write plan.md in its artifacts dir; `efk requeue <task>` to try again. |
| `PLAN_NOT_FOUND` | List plans with `efk board`. |
| `PLAN_REVIEW_INVALID` | review.json is {verdict: PASS|BLOCK, findings: [{id, severity: blocker|note, text}]} (verdict/severity case, missing ids, and {blockers,notes:[{title,detail}]} are normalized); ids unique, BLOCK needs a blocker, PASS none; every blocker needs \"line\": a non-blank plan line number from the capsule (a verbatim quote of >=12 chars is still accepted without line). |
| `PLAN_REVIEW_MISSING` | The plan reviewer must write review.json (exactly that name) in its artifacts dir; the task is retried, or `efk requeue <task>`. |
| `REVIEW_NOT_PASSED` | A plan is approvable only when its review is PASS at the current plan text. Revise a BLOCK plan with `efk plan add <id>` (queues a fresh review; `--responses` answers blockers), or wait for a running review. |
| `PLAN_REVIEW_STALE` | The plan was decided or changed while its review ran; the review task was cancelled. Nothing to do. |
| `PLAN_ROLE_MISSING` | Add a role with stage: PLAN (efk init adds `planner`), then `efk apply`. |
| `POLICY_DENIED` | The effect broke a policy limit. Read the reasons; change the proposal, not the policy. |
| `RECONCILE_MISMATCH` | The PR was merged at another head or closed; inspect it on GitHub, then requeue or cancel the task. |
| `PR_AMBIGUOUS` | More than one open PR has this task's branch as head; close the duplicates on GitHub, then run efk release again. |
| `PR_HEAD_NOT_EFK` | EFK only pushes and opens PRs for efk/ branches; have the worker commit on its efk/<task> branch and efk requeue <task>. |
| `PR_CLOSED` | Reopen the PR and efk unblock <task>, or efk cancel <task>. |
| `PR_CONFLICT` | Rebase/redo the branch (then efk unblock <task>), or efk cancel <task> and re-add it. |
| `PR_MERGED_OUTSIDE` | The PR was merged outside EFK; efk cancel <task> (re-add it if more work is needed). |
| `REPO_NOT_ALLOWED` | Add the repo (owner/name) to sdlc.repos in .factory/efk.yaml and have a human run efk apply. |
| `RESULT_INVALID` | Write $EFK_RUN_DIR/result.json as {\"summary\": ..., \"artifacts\": [...], \"pr\": {...}} with no unknown fields; the task was requeued. |
| `RESULT_NO_PR` | The worker must push its branch, open the PR and record pr {repo, number, head_sha} in result.json; requeue the task. |
| `ROLE_NOT_FOUND` | Use a role id from roles: in .factory/efk.yaml (`efk config show --effective`). |
| `RUN_NOT_FOUND` | Check the run id; only runs claimed with a config record (M4+) can be shown. |
| `SECRET_NOT_FOUND` | Store it with `security add-generic-password -s efk -a <name> -w` (macOS) or `secret-tool store --label efk service efk name <name>` (Linux), or set it in the daemon's env. |
| `SELF_APPROVE_DISABLED` | Ask a human to approve it (`efk pending`, then `efk approve effect:<id> --confirm <token>`), or have a human enable self-approval for this kind with `efk apply`. |
| `SERVICE_FAILED` | Check launchctl/systemctl output; run `efk daemon` in a terminal to see the error directly. |
| `SERVICE_UNSUPPORTED` | Run `efk daemon` under your own supervisor (tmux, a service manager). |
| `SKILL_AUDIT_FAILED` | Fix or drop the flagged files; this code covers blockers only, which --accept-warnings cannot override. |
| `SKILL_AUDIT_WARNINGS` | Review the listed warnings and scripts (sha256 shown), then rerun with --accept-warnings to install. |
| `SKILL_INSTALL_FAILED` | Check the named directory is writable and not a skill you own, then rerun efk skills install --harness <id>. |
| `STATE_VERSION_CONFLICT` | Re-read the board and retry. |
| `STATUS_CHANGED` | Re-read the board (`efk board`), check the task's new status, and retry only if the action is still right. |
| `TASK_NOT_CLAIMED` | The run's claim is gone (expired, requeued or already submitted); stop and let efk next start a fresh run. |
| `TASK_NOT_FOUND` | Use a task id from `efk board`. |
| `TEARDOWN_DIRTY` | Push, merge or copy it, or rerun the preview with --force to discard it. |
| `TEARDOWN_FAILED` | Teardown stopped partway; fix the named step and rerun the same command (finished steps are skipped). |
| `TEARDOWN_NOT_ROOT` | Run from the repository root (where .factory/ and .worktrees/ live). |
| `TEARDOWN_STALE` | Run `efk reset` / `efk uninstall` again for a fresh preview and code. |
| `UNKNOWN_VERB` | Run `efk --help` for the list of verbs. |
| `USAGE` | Run `efk <verb> --help`. |
| `VERIFY_FROM_WORKER` | Run efk verify from the supervisor or a human terminal, not from a worker run. |
| `WORKER_ENV_MISSING` | Add PATH and HOME to roles.<role>.env_allow (harness CLIs need them to start and find their login), then efk apply. |
| `WORKER_FORBIDDEN` | Ask the supervisor or a human to run this verb. |
| `WORKER_GONE` | The worker process died without submitting; the task was requeued. |
| `WORKER_NO_COMMAND` | Set exactly one of roles.<id>.harness or roles.<id>.command, then `efk apply`. |
| `WORKER_TOKEN_REQUIRED` | Run efk submit from inside the worker run (EFK_WORKER_TOKEN is set by efk next). |
| `WORKSPACE_FAILED` | Check `git worktree list`; remove a stale .worktrees/<task> with `git worktree remove --force` and retry. |
