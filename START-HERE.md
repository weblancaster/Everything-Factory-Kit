# START HERE

You are an AI assistant setting up Everything Factory Kit (EFK) for a human. EFK is one Go
binary, `efk`. Follow these steps in order; run commands yourself, but every approval is the
human's, typed in their own terminal.

## 1) Install

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
make build                 # Go 1.27+; produces dist/efk (static, no runtime deps)
./dist/efk install-self    # copies it to ~/.local/bin/efk (or --to DIR)
# also installs the efk skill into your agent harness (--skills none to skip)
```

Check: `efk --version`. Also needed: `git`, `gh` (logged in: `gh auth status`), and the agent
CLI the factory will use (e.g. `claude`, `codex`, `pi`).

## 2) Interview the human (optional, recommended)

Ask the questions EFK gives you, one at a time, in plain words; record the human's exact answer:

```sh
efk interview start              # prints the first question as JSON
efk interview answer <id> "<the human's words>"   # prints the next one; repeat until done
efk interview done               # writes .factory/intent.yaml
```

You may add follow-up questions (never answers or config): `efk interview clarify --prompt`,
run that prompt yourself, then `efk interview clarify reply.json`.

## 2a) Ask the human about recommended tools and skills

```sh
efk discover --json              # after efk interview done: recommended skills, MCP servers and kit items
```

The human has not seen these yet, and each one is their call. Show every recommendation's `ask`
(what it is, why, its source), one at a time, and wait for the answer: on an explicit yes run its
`install` command; on a no or a maybe run `efk kit decline <id>`. Never decide for them. Rerun
`efk discover` until its `undecided` list is empty; `efk init --from-intent` refuses with
`KIT_UNDECIDED` until then.

## 2b) Set up the repo

To improve a role: write `{"role":"engineer","prompt":"..."}` to a file, then `efk improve propose <file>` and `efk improve run`.
Winners are promoted automatically (`improve.auto_promote`, `improve.min_wins`). Undo with `efk improve revert <id>`.


To let the planner write the plan: `efk ask "<request>"`, run `efk daemon --once` twice, check `efk plan show <id>`,
then get the human's yes with `efk pending` → `efk plan approve <id> --confirm <token>`.


In the human's repo (a git checkout with a GitHub `origin`):

```sh
efk init --from-intent .factory/intent.yaml   # or: efk init --pack sdlc; refuses if .factory/efk.yaml exists
```

Open `.factory/efk.yaml` with the human and set: the engineer role's `harness` and `model`, the
test command under `gates.commands`, and the merge tier (`git.merge_pr.tier`: AUTO merges green
PRs, REVIEWED/HUMAN wait for the human in `efk pending`; at REVIEWED, tasks from autonomous
requests you granted still merge on their own).

## 3) Approve the config

```sh
efk pending                      # shows {"id":"config", "token": ...}
```

Ask the human to run `efk apply --confirm <token>` **in their terminal**. Never run it for them
without their explicit yes; when you relay a yes, pass their exact words with `--quote`.

## 4) Give it work

Write a plan with the human — one `## <task-id>: <title>` heading per task, the body is the task
description — then:

```sh
efk plan add plan.md             # or: efk task add <id> "<description>"
efk daemon --once                # one step per task; repeat, or run `efk daemon`
efk board                        # status of every task
efk pending                      # anything waiting on the human
```

For always-on: `efk daemon install` (launchd / systemd --user). `efk daemon status`, `efk daemon uninstall`.

## 5) Add tools

```sh
efk kit suggest                  # ranked for this factory's packs and stages
efk kit add <id>
```

## Rules

- Never edit `.factory/` by hand except `.factory/efk.yaml`, and changes there apply only after `efk apply`.
- Never approve on the human's behalf. Silence or "maybe" is a no.
- No tokens: never put `GH_TOKEN` or similar in env or config; EFK uses the human's `gh` login.
