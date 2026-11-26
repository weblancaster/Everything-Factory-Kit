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
```

`detected_harness` is the agent CLI you are running in (for example `hermes`). When the harness
question comes up, tell the human EFK will use it unless they name another.

For each workflow the human describes, write ONE workflow per file (top-level id, name, trigger,
steps, done_when) and record it; `efk interview next` then asks about its gaps, so ask the human
those too. Then run one follow-up pass per workflow and ask the human its questions:

```sh
efk interview workflow <file>                      # one per workflow
efk interview clarify --workflow <id> --prompt     # run that prompt yourself, save the reply
efk interview clarify --workflow <id> reply.json   # {"questions":[]} is fine
efk interview done                                 # writes .factory/intent.yaml
```

When `efk interview next` asks a workflow's schedule (`wf.<id>.schedule`), turn the human's words
into a 5-field cron and an IANA zone, check it, and read its `text` and next runs back to them:

```sh
efk routine preview --schedule "30 8 * * 1-5" --timezone America/New_York
```

Answer `"30 8 * * 1-5 America/New_York"` only on their yes, or `none` if they start it themselves.

You may add follow-up questions (never answers or config): `efk interview clarify --prompt`,
run that prompt yourself, then `efk interview clarify reply.json`.

## 3) Ask the human about recommended tools and skills

```sh
efk discover --json              # recommended skills, MCP servers and kit items
```

The human has not seen these yet, and each one is their call. Show every recommendation's `ask`
(what it is, why, its source), one at a time, and wait for the answer: on an explicit yes run its
`install` command; on a no or a maybe run `efk kit decline <id>`. Never decide for them. Rerun
`efk discover` until its `undecided` list is empty; `efk init` refuses with `KIT_UNDECIDED`
until then.

## 4) Draft the config, then stop

Ask the human which mode, and never choose for them: `code` (a git repo; each change ships as a
pull request) or `folder` (plain files, no git; they approve each output). In the human's repo (a
git checkout with a GitHub `origin`), or any folder for `--mode folder`:

```sh
efk init --mode code             # compiles .factory/efk.yaml from the interview (--mode folder: plain files, no git)
```

Walk the human through `.factory/efk.yaml`: each role's `harness` and `model`, the test command
under `gates.commands`, and the merge tier (`git.merge_pr.tier`: AUTO merges green PRs,
REVIEWED/HUMAN wait for the human in `efk pending`; at REVIEWED, tasks of a plan you
approved with `--autonomous` still merge on their own). **Setup ends here.** Don't approve the
config, add plans, start the daemon or add tools unless the human asks for that step.

## When the human asks for more

- Approve the config: `efk pending` shows a token; the human runs `efk apply --confirm <token>`
  in their own terminal. When you relay a yes, pass their exact words with `--quote`.
- Give it work: `efk plan add plan.md` (one `## <task-id>: <title>` heading per task), then
  `efk daemon --once` and `efk board`.
- Let the planner write the plan: `efk ask "<request>"`, `efk daemon --once` twice,
  `efk plan show <id>`, then the human approves via `efk pending`.
- Run a workflow on its schedule: `efk init` wrote `.factory/workflows/<wf>.routine.yaml` for it.
  Run `efk routine add .factory/workflows/<wf>.routine.yaml`; the human approves `routine:wf-<wf>`
  from `efk pending` (`efk routine approve wf-<wf> --confirm <token>`). Nothing fires before that yes.
- Folder factory: each verified output waits in `efk pending` as `output:<task>`. Show the human
  its run folder; they run `efk approve output:<task> --confirm <token>`, or
  `efk reject output:<task>` to have it redone. `outputs/<workflow>/latest` is the one approved last.
- Always-on: `efk daemon install`. Tools: `efk kit suggest`, `efk kit add <id>`.
  Role tuning: `efk improve propose <file>`, `efk improve run`.

## Rules

- Never edit `.factory/` by hand except `.factory/efk.yaml`, and changes there apply only after `efk apply`.
- Never run `efk init` before the interview is done, and never write `.factory/intent.yaml` yourself.
- Never approve on the human's behalf. Silence or "maybe" is a no.
- No tokens: never put `GH_TOKEN` or similar in env or config; EFK uses the human's `gh` login.
