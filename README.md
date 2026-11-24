# Everything Factory Kit (EFK)
[![CI](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml/badge.svg)](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

An agent team that plans, builds, checks, and ships, with you approving what matters.
One Go binary, `efk`. Website: https://everythingfactory.io

## Why

- Agents (Claude Code, Codex, Pi, Hermes, Antigravity) do the work; **EFK holds the keys**. Side
  effects (push, open PR, merge, post, trade) are typed *effects* that only the kernel executes,
  after policy and, where the tier says so, your approval in a terminal.
- No GitHub tokens. Push/PR/merge run with your own `gh auth login`; workers get an empty
  `GH_CONFIG_DIR` and no `GH_*` variables. See [SECURITY.md](SECURITY.md).
- Every step is one line in a hash-chained event log (`.factory/events.jsonl`); `efk board` is a replay of it.

## How it works

| Stage | Who | What happens |
| :-- | :-- | :-- |
| PLAN | You (`efk plan add`) | Tasks queued; adding the plan is your go-ahead |
| PLAN_REVIEW | Worker (`plan_reviewer` role, written by `efk init`) | Reviews each added plan and writes `review.json`; PASS queues the tasks, BLOCK waits for you. Remove the role to opt out |
| PRODUCE | Worker (harness run in `.worktrees/<task>`) | Commits on `efk/<task>`, writes `result.json` |
| VERIFY | EFK | Runs `gates.commands` on the worker's branch |
| RELEASE | EFK effects | `gh.pr_create` (push + PR), then `git.merge_pr` per its tier |

## Install

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
make build                 # Go 1.27+; produces dist/efk (static, no runtime deps)
./dist/efk install-self    # copies it to ~/.local/bin/efk (or --to DIR)
# also installs the efk skill into your agent harness (--skills none to skip)
```

## Quick start

```sh
cd your-repo                 # a git repo whose origin is on GitHub
gh auth login                # once; EFK pushes, opens and merges PRs as you. No tokens.
efk interview start            # answer, record each workflow, then efk interview done
efk discover                 # recommended tools and skills: accept (its install command) or decline (efk kit decline <id>) each
efk init                     # compiles .factory/efk.yaml from the interview
$EDITOR .factory/efk.yaml    # roles, harness, model, test command
efk pending                  # shows the config approval and its token
efk apply --confirm <token>  # in your terminal: you are the approver
efk plan add plan.md         # one "## <task-id>: title" heading per task; queues them
efk daemon --once            # PRODUCE → VERIFY → RELEASE one step per task; or `efk daemon`
efk board                    # where every task is
```

`efk daemon install` runs the daemon as a launchd agent (macOS) or systemd user unit (Linux), as you.
`scripts/e2e-fresh.sh` runs this whole flow in a temp repo with a fake worker and fake `gh`.

## Kit

`efk kit list | suggest | add <id>` — a built-in catalogue of tools per stage (MCP servers, CLIs,
checks, skills). Tools that provide an effect-gated capability (e.g. `trade.order`) are never
wired into a worker run; only the kernel's executor reaches them. `efk kit audit-skill <dir>`
scans a skill before you use it.

## Reference

- Commands and error codes: [docs/reference.md](docs/reference.md)
- Config keys: [docs/reference-config.md](docs/reference-config.md) (generated: `efk config docs`)
- Walkthrough: [docs/getting-started.md](docs/getting-started.md)
- How EFK builds itself: [docs/dogfood.md](docs/dogfood.md)
- Linux hosts (systemd daemon, PATH, desktop package): [docs/linux.md](docs/linux.md)

The desktop app in `desktop/` targets the old TypeScript CLI and is broken until ported to the Go binary.

## Contributing / Security / License

[CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · MIT — see [LICENSE](LICENSE).
