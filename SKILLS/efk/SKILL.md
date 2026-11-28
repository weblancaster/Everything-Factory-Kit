---
name: efk
description: Use when operating Everything Factory Kit (efk) in a repo — setup, plans, daemon, approvals, reset — or when running as an EFK worker inside a capsule.
---
# EFK

EFK is one Go binary, `efk`. Every verb prints JSON. Two modes; know which one you are in.

| Mode | How you know | You may | You may not |
|---|---|---|---|
| Operator | A human asked you to set up or run EFK | interview, init, plan, task, daemon, board, pending, kit, reset/uninstall dry runs | approve, apply, confirm, or edit `.factory/` (except `efk.yaml`) for the human |
| Worker | You were told to work from a capsule file | work in the capsule's workspace, commit on its branch, write result.json | push, run `gh`, merge, run `efk daemon`/`apply`/`reset` |

## Operator quick path
1. `efk --version`; check `git`, `gh auth status`, and the harness CLI.
2. `efk interview start` → ask each question in plain words → `efk interview answer <id> "<exact words>"`. For each workflow the human describes, write ONE workflow per file (top-level id, name, trigger, steps, done_when; no workflows: wrapper; see docs/reference.md#workflows) and run `efk interview workflow <file>`. Keep running `efk interview next`: it now asks about gaps in each workflow, so ask the human those too. For a workflow's schedule question (`wf.<id>.schedule`), turn the human's words into a 5-field cron and an IANA zone, run `efk routine preview --schedule "<cron>" --timezone <zone>`, read its text back to the human, and answer `"<cron> <zone>"` only on their yes (`none` if they start it themselves). Then per workflow run `efk interview clarify --workflow <id> --prompt`, answer it with your model as `{"questions":[...]}` and ingest it, and ask the human those questions. Then `efk interview done`. Required: init refuses without it, and never write `.factory/intent.yaml` yourself. When the harness question comes up, tell the human the `detected_harness` (the agent CLI you run in); EFK uses it unless they name another.
2b. `efk discover --json`, then STOP and ask the human about every recommendation: they have not seen them, and each is their call. Show each `ask` (what it is, why, source) one at a time and wait for the answer. An explicit yes → run its `install`; a no or a maybe → run its `decline` (`efk kit decline <id>`). Skip none silently and never decide for them. Rerun `efk discover` until `undecided` is empty (accepting can surface a new item); `efk init` refuses with `KIT_UNDECIDED` until then (`DISCOVER_REQUIRED` if discover has not run on this intent). Skills (`efk kit add skill:<owner>/<repo>/<skill>`) are audited and vendored into `.factory/kit/skills/` and listed in PRODUCE capsules. On `SKILL_AUDIT_WARNINGS`, show the human every warning and every script path with its sha256, ask again, and rerun with `--accept-warnings` only on an explicit yes (else decline). For an MCP server, show its url, ask the human for the command, then run `efk kit add mcp:<slug> --command <bin> [--arg a]...`; tell the human it is recorded for this factory but not yet given to workers. Never touch the human's own harness config.
3. Ask the human which mode, and never choose for them: `code` (a git repo; each change ships as a pull request) or `folder` (plain files, no git; they approve each output). Then `efk init --mode code` or `efk init --mode folder` (`MODE_REQUIRED` without one). Review `.factory/efk.yaml` with the human. **Setup ends here.**
4. Only when the human asks: `efk pending` → they run `efk apply --confirm <token>` (relay a yes with `--quote "<their exact words>"`); then `efk plan add plan.md` (one `## <task-id>: <title>` per task), or for each workflow the human wants to run now its first template (`efk plan add .factory/workflows/<wf>.part1.plan.yaml`; add later parts only after the human finished their step) → `efk daemon --once` → `efk board`. To follow one task, run `efk wait <task> --until released` instead of polling `efk board`: exit 0 when it is released, `WAIT_NEEDS_HUMAN` (exit 4) when it waits for the human (blocked, or an `efk pending` item such as its merge approval; show them `efk pending`), `WAIT_UNREACHABLE` (exit 3) when it was cancelled. To run a workflow on its schedule: `efk routine add .factory/workflows/<wf>.routine.yaml` (init wrote it); the human approves `routine:wf-<wf>` from `efk pending`, and nothing fires before that yes.
5. Folder factory: each verified output waits in `efk pending` as `output:<task>` (`approve output outputs/<workflow>/<run folder> (verified <sha7>)`). Show the human that run folder; on their yes they run `efk approve output:<task> --confirm <token>` (relay a yes with `--quote "<their exact words>"`), on a no `efk reject output:<task> --reason "<why>"` (it is redone). `outputs/<workflow>/latest` points at the output approved last; old run folders stay. Never approve or reject one yourself.

Details: references/operator.md. Worker rules: references/worker.md. Errors: references/errors.md.

## Hard rules
- Approvals are the human's. Silence or "maybe" is a no.
- Recommended tools and skills are the human's call too: the human hears about every one before `efk init`, and only their explicit yes installs one.
- No tokens in env or config; EFK uses the human's `gh` login.
- `efk reset` / `efk uninstall` without `--confirm` are dry runs; show the actions to the human first.
