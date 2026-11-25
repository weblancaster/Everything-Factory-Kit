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
CLI the factory will use (e.g. `claude`, `codex`, `pi`, `hermes`). EFK defaults to the one you are running in.

## 2) Interview the human (required)

`efk init` refuses to run without a finished interview. Ask EFK's questions one at a time, in
plain words, and record the human's exact answer. Never answer for them.

```sh
efk interview start              # first question; also prints "detected_harness"
efk interview answer <id> "<the human's words>"   # repeat until "done": true
efk interview workflow <file>    # one per workflow the human describes; answer its gap questions too
efk interview clarify --workflow <id> --prompt   # follow-up pass per workflow, then ingest the reply
efk interview done               # writes .factory/intent.yaml
efk discover --json              # ask the human about each recommendation; install or decline
```

`detected_harness` is the agent CLI you are running in (for example `hermes`). When the harness
question comes up, tell the human EFK will use it unless they name another.

In the human's repo (a git checkout with a GitHub `origin`):

```sh
efk init --mode code  # needs a finished interview; refuses if .factory/efk.yaml exists
```

Open `.factory/efk.yaml` with the human and set: the engineer role's `harness` and `model`, the
test command under `gates.commands`, and the merge tier (`git.merge_pr.tier`: AUTO merges green
PRs, REVIEWED/HUMAN wait for the human in `efk pending`). **Setup ends here.** Do the steps below
only when the human asks for them.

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
