# EFK operator guide

You run commands; every approval is the human's, typed in their own terminal. Every verb takes `--dir D` (factory state dir, default `.factory`).

## Install

```sh
make build                 # Go 1.27+; produces dist/efk
./dist/efk install-self    # copies it to ~/.local/bin/efk (or --to DIR)
```

`install-self` also installs this skill into your agent harness (`--skills none` to skip). Re-install later with `efk skills install --harness <id>`; see what is installed with `efk skills list`.

`efk skills install` installs two skills: `efk` (this one) and `efk-plan` (planning). An install from before `efk-plan` shipped shows `"installed": false, "missing": ["efk-plan"]` in `efk skills list` until you rerun `efk skills install`.

**Planning.** Planner (PLAN) and plan reviewer (PLAN_REVIEW) runs always get the built-in `efk-plan` skill in their capsule, copied from the binary, whether or not it is installed in a harness. They also get an `## Intent` section rendered from `.factory/intent.yaml` (at most 4 KB). A factory set up before the interview was required may have no intent.yaml, so its planners get no Intent section. `efk interview done` and `efk discover` report `planning.gaps`: the intent fields (constraints, never_without_me, success_metrics, cadence) left empty. Fill them for better plans.

Check: `efk --version`. Also needed: `git`, `gh` (logged in: `gh auth status`), and the agent CLI the factory will use (e.g. `claude`, `codex`, `pi`, `hermes`). EFK defaults to the one you are running in.

## Interview (required)

`efk init` refuses without a finished interview (`INTENT_REQUIRED`) and refuses an intent.yaml that `efk interview done` did not write (`INTENT_UNRECORDED`). Ask the questions EFK gives you, one at a time, in plain words; record the human's exact answer. Never answer for them.

```sh
efk interview start              # first question; also prints "detected_harness"
efk interview answer <id> "<the human's words>"   # prints the next one; repeat until done
efk interview workflow <file>    # one per workflow the human describes; then answer its gap questions
efk interview clarify --workflow <id> --prompt    # follow-up pass per workflow; ingest with clarify --workflow <id> <file>
efk interview done               # writes .factory/intent.yaml
```

`detected_harness` is the agent CLI you are running in (Claude Code, Hermes or pi, from its env; Codex and Antigravity are not detected). The `harness` question carries a `hint`: tell the human EFK uses that harness unless they name another. `efk init` prints `detected_harness` too, and `harness_note` when it is not on PATH (naming the harness used, or saying none is on PATH).

Next, recommend tools and ask the human about each one: `efk discover --json`. It reads `.factory/intent.yaml` and lists official skills (skills.sh), official MCP servers (mcpservers.org's list) and embedded catalogue items. A source that could not be reached is named under `skipped`; catalogue items always appear. Each recommendation carries `decision` (`undecided`, `accepted` or `declined`), `ask` (the question for the human: what it is, why, its source), `install` (the command for a yes) and `decline` (the command for a no, `efk kit decline <id>`); top-level `undecided` lists what still waits and `next` says what to do. The human has not seen these yet: show each `ask` one at a time and wait; run `install` on an explicit yes and `efk kit decline <id>` on a no or a maybe; never decide for them. If your harness has a question tool, ask one question per recommendation with accept and decline as its choices. Rerun `efk discover` until `undecided` is empty (an accepted catalogue item frees a slot, so a new one can appear). `efk init` refuses with `DISCOVER_REQUIRED` until discover has run on that exact intent (rerun it after editing intent.yaml) and with `KIT_UNDECIDED` while any recommendation is undecided. The list is kept in `.factory/discover.json`. When no `skill:` recommendation is listed, tell the human plainly that no official skill matched this repo, with the three counts from the `skills:` line (`skills_irrelevant`, `audit_unresolved`, `audit_failed`).

`skill:` items are audited and vendored into `.factory/kit/skills/` and shown to PRODUCE workers. For `mcp:` items show the server url, ask the human for the command, and run `efk kit add mcp:<slug> --command <bin> [--arg a]...`; the server is recorded for this factory but not yet given to workers. On `SKILL_AUDIT_WARNINGS`, show the human every warning and every script path with its sha256, ask again, and rerun with `--accept-warnings` only on an explicit yes (else decline). If an `install` fails for good (`SKILL_AUDIT_FAILED`, `KIT_NOT_OFFICIAL`), tell the human why and record it with `efk kit decline <id>`. Remove with `efk kit remove <id>` (that counts as a decline). `discover` installs nothing; `kit add` and `kit decline` are refused to workers and never touch harness config.

A workflow whose step 1 is not the human's gets a schedule question (`wf.<id>.schedule`): turn the human's words into a 5-field cron and an IANA zone, run `efk routine preview --schedule "<cron>" --timezone <zone>`, read its `text` and next runs back, and answer `"<cron> <zone>"` only on their yes, or `none` if they start it themselves. `efk init` then writes a routine draft `.factory/workflows/<wf>.routine.yaml` for it.

Lost your place: `efk interview next --json`. You may add follow-up questions (never answers or config): `efk interview clarify --prompt`, run that prompt yourself, then `efk interview clarify reply.json`.

## Init and config review

Ask the human which mode, and never choose for them: `code` (a git repo; each change ships as a pull request) or `folder` (plain files, no git or GitHub; each task writes into its own run folder `outputs/<workflow>/<UTC time>-<task>/` and they approve each output). Without `--mode`, init fails `MODE_REQUIRED`.

In the human's repo (a git checkout with a GitHub `origin`), or for a folder factory in any folder:

```sh
efk init --mode code     # needs a finished interview; refuses if .factory/efk.yaml exists
efk init --mode folder   # plain files: no git, no gh, no .gitignore
```

It also refuses until the human has decided every `efk discover` recommendation for that intent (`DISCOVER_REQUIRED`, `KIT_UNDECIDED`; see above).

Open `.factory/efk.yaml` with the human and set:
- `roles.engineer.harness` and `roles.engineer.model`
- the test command under `gates.commands`
- the merge tier `git.merge_pr.tier`: AUTO merges green PRs; REVIEWED/HUMAN wait for the human in `efk pending` (at REVIEWED, tasks of a plan the human approved with `--autonomous` still merge on their own).

Check it with `efk config check`. **Setup ends here.** Everything below runs only when the human asks for it.

## Apply

```sh
efk pending                      # shows {"id":"config", "token": ...}
```

Ask the human to run `efk apply --confirm <token>` in their terminal. Never run it for them without their explicit yes; when you relay a yes, pass their exact words with `--quote "<words>"`. Changes to `.factory/efk.yaml` apply only after `efk apply`.

## Give it work

- Plan file: one `## <task-id>: <title>` heading per task, the body is the task description. `efk plan add plan.md`.
- One task: `efk task add <id> "<description>"`.
- A workflow on its schedule: `efk routine add .factory/workflows/<wf>.routine.yaml`, then the human approves `routine:wf-<wf>` from `efk pending`; it fires only after that yes (`efk routine list` shows the next run).
- Let the planner write the plan: `efk ask "<request>"`, run `efk daemon --once` twice, check `efk plan show <id>`, then get the human's yes with `efk pending` → `efk plan approve <id> --confirm <token>`.

## Run

```sh
efk daemon --once                # one step per task; repeat, or run `efk daemon`
efk daemon install               # always-on (launchd / systemd --user)
efk daemon status
efk daemon uninstall
```

One daemon per factory.

## Approve outputs (folder factory)

A folder factory releases nothing. Each verified output waits in `efk pending` as `output:<task>`:

```sh
efk pending                                    # {"id":"output:<task>","what":"approve output outputs/<wf>/<run> (verified <sha7>)","token":...}
efk approve output:<task> --confirm <token>    # the human, in their terminal (relay a yes with --quote "<their words>")
efk reject output:<task> --reason "<why>"      # their no: the task is redone in the same run folder
```

Show the human the run folder before asking. Approval hashes the folder again: an edit since verify is `OUTPUT_CHANGED` (put it back, or reject). After an approval `outputs/<workflow>/latest` points at that run folder (a link, or a text file holding its name where links cannot be made); `efk task show <task>` prints `output` and `latest`. Old run folders stay. Never approve or reject an output for the human; an agent's `--justify` is refused (`APPROVAL_FROM_WORKER`).

## Inspect

- `efk board` — status of every task.
- `efk wait <task> --until released` — blocks until the task is released; `WAIT_NEEDS_HUMAN` (exit 4) when it is blocked or blocked_human or has an `efk pending` item (merge approval, folder output), `WAIT_UNREACHABLE` (exit 3) when it is cancelled, `WAIT_TIMEOUT` (exit 124) after `--timeout` (default 30m).
- `efk pending` — anything waiting on the human, each with a token and the exact command.
- `efk effects` — registered effect kinds.

## Tools

```sh
efk kit suggest                  # ranked for this factory's packs and stages
efk kit add <id>
```

## Start over

- `efk reset` — wipes factory state (board, events, runs, task worktrees, local `efk/*` branches, daemon service). Keeps `.factory/efk.yaml` and `intent.yaml`; the applied settings are removed, so `efk apply` is needed after.
- `efk uninstall` — like reset, but also removes `.factory/`, EFK worktrees, and EFK's `.gitignore` lines. Leaves the `efk` binary in place.
- Without `--confirm` both are dry runs listing every action and a token. Show the actions to the human; they run `efk reset --confirm <token>` (or `efk uninstall --confirm <token>`). `--force` in the preview discards dirty worktrees and unpushed `efk/*` branches — only with the human's yes.
- Run from the repo root.

## Plan review gate
A role with `stage: PLAN_REVIEW` (`efk init` writes `plan_reviewer`) gates `efk plan add`: the plan stays a draft and `<plan>.plan-review` runs. PASS approves it and queues its tasks; BLOCK leaves it in `efk pending` with `review_verdict` and `blockers` for the human to fix, reject, or approve. To fix, edit the same plan file and `efk plan add` it again under the same id: before the first task, answer every blocker with `- <blocker id>: FIX|CONTEST <note>` (missing or unknown ids fail PLAN_RESPONSES_INCOMPLETE). That records `plan_revised` (revision 2, 3, ...), keeps the old review as `prior_review`, and runs the review again with the responses and previous blockers in its capsule; any old approval token stops working. Approved or rejected plans still need a new id. Plans from `efk ask` are reviewed too but still need the human's `efk plan approve`. `efk task add` and `efk ask` are never gated. Remove the role to turn the gate off.

Run a plan autonomously (the human chooses it when approving: the plan's tasks are queued with auto-approve up to the ceiling, so agents self-approve their effects and REVIEWED merges go through; `self_approve: false` kinds and HUMAN floors still need the human; a tier HUMAN plan refuses autonomy with `AUTONOMY_TIER_HUMAN`). A request never runs autonomously on its own: `efk ask` refuses `--autonomous` (ASK_AUTONOMY_MOVED).

```
efk plan approve <id> --autonomous [--up-to reversible|irreversible|financial]   # preview: what, token, plan_token, self_approve_applied, kinds_forced_false
efk plan approve <id> --autonomous --up-to <c> --confirm <token>                # human only; changed plan/ceiling/config -> APPROVAL_STALE
```
