# Getting started

## Prereqs

- Go 1.27+ (to build), git, `gh` logged in (`gh auth status`)
- An agent CLI for the worker role: `claude`, `codex`, `pi`, `hermes` or `antigravity`

## Install

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
make build                 # Go 1.27+; produces dist/efk (static, no runtime deps)
./dist/efk install-self    # copies it to ~/.local/bin/efk (or --to DIR)
# also installs the efk skill into your agent harness (--skills none to skip)
```

## Walkthrough (from scratch to a merged PR)

```sh
cd your-repo                 # a git repo whose origin is on GitHub
gh auth login                # once; EFK pushes, opens and merges PRs as you. No tokens.
efk interview start            # answer, record each workflow, then efk interview done
efk discover                 # recommended skills, MCP servers and kit items: accept (its install command) or decline (efk kit decline <id>) each
efk init --mode code         # compiles .factory/efk.yaml from the interview (waits until each recommendation is decided)
$EDITOR .factory/efk.yaml    # roles, harness, model, test command
efk pending                  # shows the config approval and its token
efk apply --confirm <token>  # in your terminal: you are the approver
efk plan add plan.md         # one "## <task-id>: title" heading per task; queues them
efk daemon --once            # PRODUCE → VERIFY → RELEASE one step per task; or `efk daemon`
efk board                    # where every task is
```

In the desktop app: **New factory** opens a window with five stages (Folder, About, Workflows, Tools, Create). It runs the same steps (interview, recommendations, `efk init`, `efk daemon install`) in a folder you pick, and asks your agent CLI for each workflow's follow-up questions (`efk interview clarify --workflow <id> --run`). **Set up with your AI agent or in a terminal instead**, under the folder prompt, shows the same steps to run yourself.

What each daemon tick does for a task:

1. **queued** → `git worktree add .worktrees/<task> -b efk/<task>`, then `efk next --task <task>`
   runs the engineer's harness there with a capsule (task text, where to write `result.json`).
2. The worker commits and writes `result.json` (`{"summary": "...", "branch": "efk/<task>"}`). No
   result → the task is retried once automatically, then **blocked** (`NO_RESULT`); `efk unblock <task>` after fixing.
3. **submitted** → `efk verify` runs `gates.commands` in the worktree.
4. **verified (fail)** → `efk requeue` (up to `retries`); **verified (pass)** → `efk release`:
   `gh.pr_create` pushes the branch and opens the PR; `git.merge_pr` merges when its tier allows
   (AUTO now; REVIEWED/HUMAN after `efk approve effect:<id> --confirm <token>` in your terminal).

## Run it all the time

```sh
efk daemon install      # launchd (macOS) / systemd --user (Linux)
efk daemon status
efk daemon uninstall
```

On Linux the service keeps the PATH of the shell that installed it; see [linux.md](linux.md).

## Troubleshooting

- `GH_AUTH_MISSING` → `gh auth login`.
- `CONFIG_NOT_APPLIED` → `efk pending`, then `efk apply --confirm <token>` in a terminal.
- `DAEMON_RUNNING` → another daemon holds `.factory/locks/daemon.lock`.
- Every error prints its remediation; the full table is in [reference.md](reference.md#error-codes).

## Start over or remove EFK

`efk reset` shows what it would wipe and a token; `efk reset --confirm <token>` does it and keeps your efk.yaml and intent.yaml (run `efk apply` again afterwards).
`efk uninstall` does the same and removes `.factory/`, `.worktrees/` and EFK's `.gitignore` lines too. Remote branches and PRs are never touched.
