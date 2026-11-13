# Reference

Pipeline (fixed): PLAN -> PRODUCE -> VERIFY -> RELEASE. State lives in `.factory/events.jsonl`; `board.json` is `replay(events)`.

The canonical CLI reference is `efk guide --reference`.

Verbs: `init [--from <draft>]` · `validate [draft]` · `plan add <file>` · `plan review <plan_id> [--allow-unknown-author]` · `approve <plan>` · `next --role <r> --json` · `submit <run>` · `verify <run> --verdict <file>` · `release <run>` · `board` · `resume` · `stats [--history]` · `audit` · `introspect [--since ISO] [--all]` · `improve [--since ISO] [--all]` · `watch [--port 4747] [--once]` · `run-loop --role <r> [--once]` · `doctor [--canary] [--adapter <n>]` · `exec <file> [args...]` · `render`.
Additional lessons verbs: `lessons propose [--since ISO]`, `lessons list [--role <id>] [--history]`, `lessons approve <role>/<id>`, `lessons revert <role>/<id> --reason <text>`.
Human cancellation verb: `cancel <task_id> --reason <text>`. 
Also available: `config [--json]`.
Also available: `install-self [--json] [--dir <path>]`, `guide --harness <id> [--name <factory name>]`.
Additional harness verbs: `harness [--json]`, `harness install [--harness <id>] [--only <integration>] [--dry-run]`, `harness uninstall [--harness <id>] [--only <integration>] [--dry-run]`.
`pending [--json]` lists every decision waiting on a human (reviewed plans, HUMAN releases, blocked tasks, paused daemon roles/budget, gated role prompts) with a `confirm` token and the exact command; it is read-only. With `plan_review.required: true`, plans are hidden from pending until `efk plan review` passes.
It also lists unapproved lesson files as kind `lesson`.
`notifications [--json]` is a read-only feed built from `pending`, with final notification titles/bodies plus deep links in the form `#open=<kind>:<id>`.
`wait [--since <seq>] [--timeout <sec>] [--only human] [--json]` blocks until factory events advance past `--since` (default: current last seq), then reports status-changing task/plan events plus current pending items; timeout defaults to 1800 seconds (range 1..86400), and `--only human` waits until at least one returned change has `needs_human: true`.
Blocked pending items also include `cancel_command`.
`efk compile-workflows <workflows.md> [--out <draft.yaml>] [--name <factory name>]` compiles workflows into a draft factory configuration deterministically. Without `--out` it prints YAML to stdout; with `--out` it writes the draft and generates `checks/check-nonempty.ts` next to it if not present, refusing to overwrite an existing `--out` file.
`harness guard [--worktree-dir <rel>]` reads one JSON action from stdin and exits 0 on allow or 2 on deny.
Chat mode adds `--by-chat --quote "..." --confirm <token>` on `approve`, `release`, `roles approve`, `unblock`, and `daemon resume <role|all|budget>` when `approval: chat` is enabled.
Lessons approvals/reverts use the same chat flags: `lessons approve <role>/<id>` and `lessons revert <role>/<id> --reason <text>`.
`cancel` is also a human verb and uses `--by-chat --quote "..."` in chat mode, intentionally without `--confirm`.
`efk apply [draft]` applies changes to a running factory without wiping the board; when draft is omitted it defaults to `.factory/config/factory.yaml`; in chat mode it accepts `--by-chat --quote "..." --confirm <token>`. 
`efk install-self` atomically installs the running efk binary to `~/.efk/bin/efk` by default (Windows: `%LOCALAPPDATA%\\efk\\bin\\efk.exe`), does not edit shell rc files, and returns `{path,version,sha256,changed,on_path,quarantined}`.
`efk guide --harness <id>` prepends harness setup (`export EFK_ACTOR=agent:<id>`, optional `~/EFK/<name>` workspace hint), then includes START-HERE verbatim and ends with `efk daemon install` to register the factory.
Rejection: `efk reject <plan_id|run_id> --reason "<text>"` records why a human said no to a plan or release. In chat mode, add `--by-chat --quote "<words>" --confirm <token>`.
Errors are `{error_code, message, remediation}` JSON on stderr; exit 75 = `BOARD_LOCKED`. Add `--expect-version N` to a mutation to fail with `STATE_VERSION_CONFLICT` if the board moved.
`efk harness` returns `HARNESS_UNKNOWN` when `EFK_HARNESS_ADAPTER` names an unregistered adapter id.
Harness install refuses unmarked or conflicting targets with `HARNESS_FILE_CONFLICT`.
`efk harness guard` is a deny-on-2 tripwire: it reads one JSON object from stdin, prints nothing and exits 0 on allow, and prints exactly one JSON line `{decision:"deny",rule,reason}` with exit 2 on deny (including malformed input via rule `invalid-input`).
`efk doctor` reports `WARN HARNESS_INTEGRATION_DRIFT` when installed harness-managed files are missing or changed.
Locks wait up to `EFK_LOCK_WAIT_MS` (default 30000 ms, clamped to 1000..300000 ms).

Factories index: `efk daemon install` upserts a per-machine registry entry in `EFK_FACTORIES` (absolute path) or `${dirname(resolveUserConfigPath())}/factories.json` when unset. `efk factories --json` returns registered factories with `{running,missing,valid}` status; `efk factories forget <id>` removes an entry only when the daemon service is uninstalled; `efk factories reassign-port <id>` assigns a new free watch port. Invalid registry JSON/shape fails with `REGISTRY_CORRUPT` and does not rewrite the file.

`efk watch` uses the registered factory watch port by default (fallback 4747) and exposes `GET /api/identity` -> `{ "root": "<realpath>" }` with the same localhost Host-header guard as other watch routes.

Checks run with `EFK_ARTIFACTS_DIR`, `EFK_RUN_DIR`, `EFK_RUN_ID` set. Use `efk exec <file> [args...]` for `.ts`/`.js` check scripts. A draft is YAML or JSON; see `templates/draft.example.yaml` and `schema/efk.schema.json`.

Checks run outside the board lock; long-running L1 checks do not hold `acquireLock`. Exit code `13` is reserved for baseline-red detection when `verify.baseline_red: on`: every failed L1 check must exit `13`, none may time out, and L2 must pass for efk core to emit `requeued` with `error_code: BASELINE_RED` (attempt budget reset via `attempt_base = attempt`). Default is `verify.baseline_red: off`, where exit `13` is treated like any ordinary failing check.

`efk audit` scans FACTORY.md, role prompts, and plan descriptions for prompt debt findings. `efk introspect` summarizes run-level outcomes and failure clusters from event logs and verdict files, using check-signature cluster keys (`check:<id>: <signature>`) and excluding stale clusters by default after 3 later passing runs (`STALE_AFTER = 3`). `efk improve` turns hot clusters plus audit findings into a draft plan under `.factory/proposals/` and never auto-approves it; pass `--all` on either command to include stale clusters.

Retries are attempt-aware: attempt 2 capsules include a scrubbed summary of the previous attempt's failed L1 checks and failed L2 citations (or the prior error code when no verdict exists), and when the prior `pr.json` branch is present, `.factory/runs/<run>/continue.json` lets build worktrees continue from `origin/<branch>` if that remote branch still exists. Retries now also reuse the same branch and PR when possible (recording both branch and PR number in continue.json), falling back only when branch reuse is unavailable. Capsule lines now carry ids (`L1:<check_id>`, `L2:<criterion_id>`, `CONFLICT:main`, `HUMAN:rejection`, or `ERR:<code>`).

On attempts after the first, producers may include `result.json.responses` as `[{"id","action":"FIX"|"CONTEST","note","citation?"}]`. `submit` enforces that every listed retry id from the previous attempt has exactly one response, rejects unknown/duplicate ids, requires non-empty citation for `CONTEST`, and rejects `CONTEST` for `HUMAN:*`, `ERR:*`, `CONFLICT:*`, and `BASELINE:*` ids with `RESPONSES_INCOMPLETE`. First attempts ignore `responses`.

Producer capsules include an `## Acceptance criteria (graded)` section listing every rubric criterion in plan order with instructions to cite tests and supply an optional `evidence` map in `result.json`. Verifier capsules include producer-claimed evidence when present. On retry attempts, verifier capsules also include: `A CONTEST response is valid only if its citation supports it; otherwise score the criterion 0.` Evidence is optional and advisory. `result.json` accepts an optional `evidence` object mapping rubric ids to strings (<= 300 chars); unknown ids, non-string, or empty values are dropped, and values over 300 characters are truncated with trailing `...`. When malformed evidence entries or unknown ids are encountered, submit records them in `.factory/runs/<run>/evidence-warnings.json` without failing with `RESULT_INVALID`.

Plan review uses configurable lenses under `plan_review.lenses` (default: `[{id: readiness, standard: builtin:readiness}]`). Lens standards are YAML files with `criteria: [{id, criterion}]`; each criterion id must match `^[A-Za-z0-9][A-Za-z0-9_-]*$`. Built-ins currently support `builtin:readiness` (`PR-1..PR-8`).

When more than one lens is configured, review criterion ids are namespaced as `<lens>/<id>` and all must be scored `1` with non-empty citations. `plan_review.max_rounds` (integer >= 1) caps fail verdict rounds per plan (timeouts/invalid output do not count); once reached, `efk plan review` returns `PLAN_REVIEW_ROUNDS_EXCEEDED`, daemon skips further reviews for that plan, and `efk pending --json` shows `review cap reached` in the plan summary.

Plan review output must include stable finding ids (`F-1`, `F-2`, ...): `{"criteria":[...],"findings":[{"id","severity","text"}]}`. Missing/duplicate finding ids make the review verdict fail with `REVIEW_INVALID`.

`efk plan add <file> --responses <responses.yaml>` is required when revising a plan after a failed id-based review with blocker findings. Responses are YAML/JSON list entries (or `{responses:[...]}`) of `{id, action:"FIX"|"CONTEST", note, citation?}`. Every blocker id needs exactly one response; otherwise `RESPONSES_INCOMPLETE`. Legacy failed reviews without finding ids are still accepted for revision with a warning.

When present, the next plan-review capsule includes `## Prior findings and responses` and asks the reviewer to re-raise any rejected `CONTEST` as a new blocker finding id.

Citation policy is configured under `verify.citations` (`free` default, or `artifact`). `free` keeps current behaviour (any non-empty citation can support score 1). In `artifact` mode, a rubric criterion can score 1 only if its citation matches `<path>[:<line>[-<line>]]`, resolves to either a listed artifact path or a file under a listed artifact directory, and cited lines are within file bounds. Unresolved citations are forced to score 0 and recorded as `citation_unresolved: true` in `.factory/runs/<run>/verdict.json`. In `artifact` mode only, verifier capsules include the citation rule and the full list of citable artifact paths.

## Checkpoint reviews

`verify.checkpoints` controls checkpoint submits (`off` default, `on` to enable). There is no checkpoint count setting (`verify.max_checkpoints` is invalid): the rubric size bounds checkpoints to at most `N-1` for `N` criteria because every checkpoint must add at least one new criterion and cannot cover the full rubric.

When checkpoints are enabled, producers may add optional checkpoint data to result.json:

```json
{"checkpoint":{"criteria":["AC-1","AC-2"]}}
```

Checkpoint grading is cumulative: each checkpoint grades `already passed ∪ newly claimed`, and those passed criteria are re-graded at each later checkpoint and on the final submit. A checkpoint pass emits `checkpoint_passed`, resets attempt budget base (`attempt_base = attempt`), and requeues the task without consuming attempt budget. A checkpoint fail behaves like any verify fail and consumes an attempt. Only final submits (no checkpoint that covers the full rubric) can emit `verified_pass` and proceed to release.

Plan review checks `PR-7`: each acceptance criterion names one checkable behaviour or lists sub-cases explicitly, and none requires evidence that only exists after the verifier runs.

Roles with `requires_pr: true` (PRODUCE only) must list a valid `.factory/artifacts/<run>/pr.json` ({number>0, branch≠main, head_sha 40 lowercase hex}) in result.json or `submit` ends the attempt `RESULT_INVALID`; the check is offline, remote PR verification belongs in an L1 check.

Optional `limits.max_producers` configures the maximum allowed PRODUCE roles (integer 1..12, default 3).

Optional `autonomy: { allow: true|false }` controls whether humans may approve plans with `--autonomous`. Default is false. Non-boolean `autonomy.allow` is `CONFIG_INVALID`. With `autonomy.allow: true`, `efk pending --json` includes plan `autonomous_command`, daemon may auto-release HUMAN tasks after `verified_pass` when the plan is still unchanged, and `efk autonomy off <plan> [--reason <text>]` revokes that mode for the plan.

## User config

EFK reads optional per-user settings from this path order:
1. `$EFK_USER_CONFIG`
2. `$XDG_CONFIG_HOME/efk/config.yaml`
3. `~/.config/efk/config.yaml`

Missing file means no user settings (not an error).

Supported keys (all optional):
- `model: <string>` — default author model for `plan add`
- `autonomy: { default: on|off }` — default for `efk approve` (`--no-autonomous` forces off)
- `checkpoints: { enabled: on|off }` — user override for checkpoint reviews (`on` can enable when factory is off; `off` can disable when factory is on)

Model precedence is `EFK_MODEL` env > user `model` > none.

User config never widens factory policy: if user `autonomy.default: on` but factory `autonomy.allow` is not true, plain `efk approve` falls back to non-autonomous approval and prints a one-line notice; explicit `--autonomous` still fails `AUTONOMY_NOT_ALLOWED`.

`efk config [--json]` prints effective user settings and sources. `checkpoints.enabled` source is `user:<path>` when set in user config, otherwise `default` (which follows factory `verify.checkpoints`). It also prints the resolved user config path.

Release outcomes reserve exit codes for every `release.command`: `0` = merged now (`released`), `10` = already merged externally (`released` with `merged_externally=true`; `MERGED_UNVERIFIED_HEAD` if verified head differs), `11` = head moved (`reverify`, task returns to `submitted`), `12` = conflicts with base (`rebuild`, task requeued with `MERGE_CONFLICT`), any other non-zero = blocked with `RELEASE_HOOK_FAILED`.

Task cancel: `efk cancel <task_id> --reason "..."` is allowed from non-terminal statuses (`queued`, `claimed`, `submitted`, `verified_pass`, `verified_fail`, `blocked*`) and sets terminal status `cancelled`. If the task was in flight (`claimed`/`submitted`), efk waits for `.factory/runs/<run>/worker.pid` to disappear (or a dead pid) before running an optional cleanup hook.

Optional hook config: `cancel: { command: "..." }`. Hook env vars: `EFK_TASK_ID`, `EFK_RUN_IDS` (space-separated attempts, oldest-first), `EFK_ARTIFACTS_ROOT`, `EFK_CANCEL_REASON`. Hook timeout is 300s; timeout/non-zero marks cleanup failed but does not un-cancel the task. Hook output is written to `.factory/runs/<latest-run>/cancel.log` (or `.factory/cancel/<task_id>.log` when never claimed). If a worker pushes after cleanup, rerun manually: `EFK_TASK_ID=... EFK_RUN_IDS="..." bun factory/cancel.ts`.

Non-software example: a content factory can set `cancel.command` to unschedule draft posts from a CMS queue when an editorial task is cancelled.

## Harness adapters (v1-B)

`SKILL.md` interviews you into a draft; `seeds/` are starting points; `adapters/` holds presets (Pi, Antigravity, Claude Code, Codex; evidence in `adapters/README.md`). `efk run-loop` runs a role's `adapters.<n>.worker_cmd` headless: stdin `/dev/null`, own process group, SIGTERM then SIGKILL after `budgets.wall_sec` (attempt ends `CLAIM_EXPIRED`), env limited to that role's `env_allow` names. **Pull mode inherits the host harness env; `env_allow` does not apply** and `efk doctor` prints `WARN PULL_MODE_ENV_UNFILTERED`. `efk init` also renders `AGENTS.md` from `FACTORY.md` (`efk render` regenerates it). Pi harness detection evidence uses env markers only (`PI_MODEL`, `PI_CODING_AGENT=true`, `AI_AGENT=pi`) and currently maps to `model_env` capability only (no installable integrations). For plan review, env filtering uses the role bound to `plan_review.adapter`, or the PLAN role when none is bound; if that role omits `PATH`, `efk doctor` prints `WARN PLAN_REVIEW_ENV_NO_PATH`. `efk doctor` may also print `WARN SAME_MODEL_FAMILY` and `WARN MODEL_FAMILY_UNKNOWN` from a simple model-name prefix heuristic (after the last `/`, lower-cased, stopping at the first `-` or `.`, so `gpt` vs `o3` is treated as split and aliases are not normalized).
Hermes is also available as an adapter preset (`adapters/hermes.yaml`) with evidence in `adapters/README.md`.
`max_active_runs` caps claimed PRODUCE tasks, is enforced under the board lock in `next`, and multiple run-loop processes can run concurrently when the cap is greater than 1.

Claude Code harness evidence for detection + guard + role-skill + notify wiring is documented in `adapters/README.md` (CLAUDECODE env, `.claude/settings.json` PreToolUse/Notification hooks, `.claude/agents/` subagent files).

### worker_cmd placeholders

`worker_cmd` supports five shell-quoted placeholders: `{root}`, `{capsule_path}`, `{run_dir}`, `{artifacts_dir}`, and `{model}`. Keep the adapter's `model:` as the single source for model-family checks in `efk doctor`; use `--model {model}` in the command rather than hardcoding the model twice.

## Known limit: the approval gate is not adversary-proof

`efk approve` (and `efk release` for tier HUMAN) requires stdin and stdout to be TTYs and a typed-back random 6-word phrase. It stops accidental self-approval. An agent that can open a pty and read the challenge can pass it. Accepted by the owner 2026-11-06; stronger approval (keychain) is not planned.

Default mode is `approval: tty`.

Opt-in chat mode (`approval: chat`): `efk approve --by-chat --quote "..."`, `efk reject <plan_id|run_id> --by-chat --quote "..."`, `efk release <run> --by-chat --quote "..."`, `efk roles approve <id> --by-chat --quote "..."`, `efk workflows approve <id> --by-chat --quote "..."`, `efk unblock <task_id> --by-chat --quote "..."`, and `efk unlock --force --by-chat --quote "..."` skip the phrase and trust the agent/operator to relay the human's words honestly; the quote hash is logged (owner decision 2026-11-07).
Lessons also support chat approvals: `efk lessons approve <role>/<id> --by-chat --quote "..."` and `efk lessons revert <role>/<id> --reason "..." --by-chat --quote "..."`.

## AI session as the human interface (approval: chat)

With `approval: chat`, the human talks to an AI session and the AI runs every efk command for them. The rendered `AGENTS.md` gets a "Human proxy" section with these rules:

1. `efk pending --json` returns `{items:[{kind, id, summary, confirm, command}]}`. `kind` is `plan`, `release`, `blocked`, `paused`, `role`, or `workflow`. It never writes state.
   Lesson approvals appear as `kind: lesson`.
2. The AI shows the human each item's `summary` and asks about that one item. Only a clear yes about that item counts; anything unclear is a no.
3. The AI runs the item's `command` with `--quote` set to the human's exact words and `--confirm` set to the item's token.

`confirm` is the first 8 hex characters of sha256 over the exact content being approved: for `plan`, plan body + `\n` + plan-review file bytes (when present); for `release`, `pr.json` head_sha + `\n` + `verdict.json` bytes; for `blocked`, `task_id + \n + status + \n + attempt + \n + last_error`; for `role`, the role prompt file bytes; and for `workflow`, the workflow file bytes. In chat mode `--confirm` is required (`APPROVAL_CONFIRM_REQUIRED`). A token that no longer matches fails `APPROVAL_STALE` and records nothing. In tty mode `--confirm` is optional and checked when given. Chat approval is still refused from worker/check environments (`APPROVAL_FROM_WORKER`), and `efk unlock --force` stays terminal-only.
Lessons use confirm tokens from current lesson file bytes.

Reviewer lease: `next --role <verify-role>` emits `review_claimed` for the selected `submitted` task and sets `lease_expires_at` to `now + budgets.wall_sec`; task status stays `submitted`. While that lease is still live, other verifier pulls skip the task; if all submitted tasks are leased, `next` returns `{"task":null}`. Lease state is derived in replay (`review_lease_expires_at`) and is cleared by later `verified_pass`, `verified_fail`, `review_failed`, `requeued`, `blocked*`, or `reverify` events for that task.

## Workflow intent in capsules

Plan tasks may include an optional `workflow: <id>` field (matching `^[a-z0-9-]+$`). When defined, `efk plan add` requires `.factory/workflows/<id>.md` to exist (imported via `efk import-workflows`).

When claiming a PRODUCE task with `workflow`, `efk next` copies the workflow file into `.factory/runs/<run>/intent.md` and inserts a `## Intent (workflow <id>)` section into the producer capsule directly after the task description, followed by instructions to follow the intent and note any conflicts in `result.json`. When claiming a VERIFY task for a run with `intent.md`, `next` inserts a `## Intent` section before `## rubric.json`, instructing the reviewer to score 0 any criterion contradicting that intent.

When `.factory/runs/<run>/intent.md` exists, it is covered by the run contract hash, so modifying it after claim triggers `TAMPER_DETECTED` on submit or verify.

## Compiling workflows into a draft factory

`efk compile-workflows <workflows.md> [--out <draft.yaml>] [--name <factory name>]` deterministically maps workflow definitions into a draft factory:
- **Roles**: creates one PLAN `planner`, one VERIFY `reviewer`, and one RELEASE `releaser`.
- **PRODUCE roles**: workflows are grouped by `Role:` if set, or by identical `Ships to:` text (slugified). Generated ids equal to `planner`, `reviewer`, or `releaser` get a `-work` suffix; empty slugs become `producer-<n>` (n = group order); duplicate ids get `-2`, `-3`, etc. in file order. Ids match `^[a-z][a-z0-9-]*$`. When 4 to 12 PRODUCE roles are generated, `limits.max_producers` is emitted matching the count; more than 12 PRODUCE roles fails with `WORKFLOWS_NEED_GROUPING`.
- **PRODUCE role bodies**: contains each workflow's title, Steps, Rules, Exceptions, Quality bar, Done when, and "Read the Intent section in your capsule".
- **Reviewer role body**: contains each workflow's title, Checked by, Quality bar, Good example, Bad example, and "Score 0 when the work breaks a Rule or Never without me".
- **Tiers**: produces `{ match: { role }, min_tier: HUMAN }` rules for any PRODUCE role containing a workflow with `Never without me:` or `Approval points:`.
- **Defaults**: `approval: chat`, `budgets: { wall_sec: 1800, claim_ttl_sec: 3600, max_active_runs: 2 }`, `release: {}`, and a single script check `artifact-nonempty`.
- **Limits**: role bodies must not exceed 120 lines and FACTORY.md index must not exceed 100 lines; otherwise fails with `WORKFLOWS_TOO_LARGE`.

## Workflow approvals

Workflows define user intent and require human approval before being executed by tasks.

1. `efk workflows diff <id>`: prints a unified diff between the approved workflow text and current `.factory/workflows/<id>.md` (shows the entire workflow if not yet approved).
2. `efk workflows approve <id>`: human approval verb (via interactive challenge or `--by-chat --quote ... --confirm <token>`). Emits `workflow_approved` recording `workflow_id`, `workflow_sha256`, and the approved content. The board tracks `{approved_sha256, approved_body, version}` under `workflows: {<id>: ...}`.
3. `efk pending`: lists any workflow file whose content hash differs from its approved hash as kind `workflow` with confirm token `confirmToken(workflow_body)`.
4. Gating: `efk next` refuses any task referencing `workflow: <id>` with `WORKFLOW_UNAPPROVED` if the workflow's current content is not approved. Tasks without `workflow:` are unaffected.
5. Re-importing: `efk import-workflows` writes changed workflow files without auto-approving them, placing them into `efk pending` until approved.

## Running in the background

`efk daemon [--once] [--interval <sec>]` (default interval 30s, minimum 5s) runs one supervised loop that keeps the factory moving.

Each tick runs in this sequence:
1. **Plan review**: for each plan with `plan_review` configured where the latest sha256 has no review verdict, runs `planReview(ctx, id)`. Plans at `plan_review.max_rounds` cap are skipped silently. Other errors are recorded in the tick log rather than thrown.
2. **Workers (parallel pool)**: starts run-loop workers without waiting for them to finish.
   - PRODUCE: starts new `runLoop(ctx, role, {once: true})` workers while `(claimed tasks + workers started this tick) < budgets.max_active_runs`, up to one new worker per queued task.
   - VERIFY: starts one `runLoop(ctx, role, {once: true})` worker per submitted task without a live review lease, capped at `budgets.max_active_runs` live VERIFY workers.
   - Settled workers are removed from the in-flight set; their outcomes/errors are folded into a later heartbeat's `last_tick.errors`.
   - Per-role self-recovery: if a role tick ends `worker_failed`, `timeout`, or `invalid`, that role is skipped for `min(60 * 2^(n-1), 3600)` seconds (`n` = consecutive failing ticks), tracked in `daemon.json.roles.<id>.{failures,next_at}`. A successful run resets `n`. At `n >= 5`, `roles.<id>.paused` is set to `REPEATED_FAILURES` until resumed.
3. **Budgets + release**: optional `budgets.daily_usd` and `budgets.weekly_usd` caps pause daemon plan review + workers once current local day / ISO-week spend (`sum(cost_usd)`) is at or above cap. While paused, `daemon.json.paused` is `BUDGET_EXCEEDED` and only release continues (`release(ctx, run)` for `verified_pass` tasks with tier `AUTO` or `REVIEWED`). Tasks with `HUMAN` or `HUMAN` tiers are never released automatically.
4. **Notify**: calls the notify step last to alert the user via OS notifications when decisions wait on them or daily digests are due.

Daemon properties and lifecycle:
- **Agent actor**: daemon runs with actor `agent:daemon` (or the agent actor specified in `EFK_ACTOR`). Setting `EFK_ACTOR=human:...` is refused with USAGE "daemon runs as an agent".
- **Safety**: never executes human verbs (`approve`, `roles approve`, `unblock`, `unlock`, or human-tier releases). Approvals are never taken from notifications.
- **Single instance**: writes `.factory/daemon.pid`; if a live pid is found, startup aborts with `DAEMON_RUNNING`. Stale pid files are automatically replaced.
- **Heartbeat**: writes `.factory/daemon.json` after every tick via atomic rename (`{pid, started_at, last_tick_at, ticks, in_flight: {produce, verify}, last_tick: {plan_reviews, runs, releases, errors: [{step, code}]}, roles, paused, budget_resume}`). `last_tick.runs` is the number of workers started in that tick.
- **Shutdown**: on `SIGINT` or `SIGTERM`, stops starting workers, waits (up to `budgets.wall_sec`) for in-flight workers to settle, removes `daemon.pid`, and exits 0. `--once` runs one tick, then waits for workers started by that tick before exiting.
- **Resume controls**: `efk daemon resume <role|all|budget>` is a human approval verb. `role` clears `REPEATED_FAILURES` for one role; `all` clears every paused role; `budget` temporarily lifts `BUDGET_EXCEEDED` until the current day/week window rolls over (then caps apply again). Pending shows these as `kind: paused` with a confirm token derived from daemon paused state.
- **Status & UI**: `efk daemon status` prints `daemon.json` plus `running: boolean` and `service: {installed: bool, path}`. `efk watch` includes daemon status in its view model and displays a status indicator in the header.
- **Dashboard deep links**: hash links of the form `#open=<kind>:<id>` open the matching task/plan drawer or focus the relevant section.
- **Background OS service**: `efk daemon install [--dry-run]` and `efk daemon uninstall [--dry-run]` manage the daemon as an OS user service surviving logout and reboot (`launchd` on macOS, `systemd --user` on Linux, `schtasks` on Windows). Ask the user if the factory should keep running in the background; only on a clear yes run `efk daemon install`. Unit files only inherit `EFK_ACTOR=agent:daemon`, `PATH`, and `HOME`. `efk doctor` flags a finding when the service is installed but heartbeat is stale (> 3x interval).


## OS notifications

`efk notify [--test] [--json]` notifies the user via their operating system's built-in notification system when decisions wait on them in `efk pending`.
Approvals are never taken from notifications: OS notifications cannot carry the human's words safely, so approvals stay in the AI session (chat) or terminal with `--quote`/`--confirm`.
Set `EFK_NOTIFY=off` to disable OS notification process execution (useful for tests and headless runs).
Configured under `notify:` in `efk.yaml`:
- `enabled`: boolean (default `true`)
- `quiet_hours`: `"HH-HH"` local time range (e.g. `"22-08"`) during which sending is suppressed (items remain unseen until after)
- `digest`: `"off"` | `"daily"` (default `"off"`)
- `digest_at`: `"HH:MM"` local time for daily digest (default `"09:00"`)


