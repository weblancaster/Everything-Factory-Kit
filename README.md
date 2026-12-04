# Everything Factory Kit (EFK)
[![CI](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml/badge.svg)](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

EFK turns the AI agent you already use into a small factory. Every job is planned and reviewed
before work starts, built by your agent in its own workspace, checked by your own tests, and
released only when the policy you set, or you yourself, says yes. It is one Go binary, `efk`, and it
runs on your machine.

Website: https://everythingfactory.io · Status: `2.0.0-dev`, macOS and Linux · EFK is built with EFK.

## The problem

Coding agents are good at doing a task and bad at running a job. One long chat collects unrelated
work until details get lost. Nobody agrees on what "done" means before the typing starts. And the
model that made a mistake is the same one that declares it fixed. The usual answer is a person
watching every step, which caps how much an agent can do.

EFK's bet is that the missing piece is not a smarter model but a production line around the one you
have: a written plan that a model from another family reviews, an isolated build, checks the builder
cannot argue with, and a release step that only the line itself can perform.

## How it works

```
plan.md or efk ask ─▶ PLAN_REVIEW ─▶ PRODUCE ─────────▶ VERIFY ─────────▶ RELEASE
                      reviewer       your agent in a    your own gates     push + PR + merge,
                      PASS / BLOCK   git worktree       on its branch      or your approval
```

| Stage | Who | What happens |
| :-- | :-- | :-- |
| PLAN | You (`efk plan add`) or the planner role (`efk ask`) | Tasks are written down before any work starts |
| PLAN_REVIEW | Worker (`plan_reviewer` role) | Reviews each plan and writes `review.json`; PASS queues the tasks, BLOCK waits for you |
| PRODUCE | Worker (your agent CLI in `.worktrees/<task>`) | Commits on `efk/<task>` and writes `result.json` |
| VERIFY | EFK | Runs `gates.commands` on the worker's branch; a red gate sends the task back with the failure |
| RELEASE | EFK effects | `gh.pr_create` pushes and opens the PR, `git.merge_pr` merges at its tier. A folder factory releases nothing: you approve each output where it is |

Every step is one event in `.factory/events.jsonl`. `efk board` replays that log, and
`efk verify-log` checks its hash chain.

## Technical approach

These are the choices that decide whether you can trust an agent with real work, and why each one was made.

**Agents propose; the kernel acts.** Workers run your agent CLI (Claude Code, Codex, Pi, Hermes or
Antigravity) with no GitHub credentials. They can commit on their branch and nothing more. Anything
that leaves the factory, such as pushing, opening a PR or merging, is a typed *effect* that only
the `efk` process executes, after policy checks written in code rather than in a prompt. Each effect
kind has a tier: `AUTO` runs when the gates are green, while `REVIEWED` and `HUMAN` wait in
`efk pending`. `efk killswitch on` denies every irreversible or financial effect at once. Merging
a PR counts as reversible, so the killswitch does not stop merges; set
`effects.git.merge_pr.tier: HUMAN` or stop the daemon for that.

**Your yes is typed, not inferred.** An approval is bound to a one-time token that `efk pending`
prints and that a person types (`efk apply --confirm <token>`). When an agent relays a yes from
chat, it passes your exact words with `--quote`. Silence or "maybe" is a no. The gate stops
accidents and rule-following agents, not a hostile process running as you; the
[known limit](docs/reference.md#known-limit-the-approval-gate-is-not-adversary-proof) says exactly
where the line is.

**No tokens.** EFK pushes, opens PRs and merges with your own `gh auth login`. Workers get an empty
`GH_CONFIG_DIR` and no `GH_*` or `GITHUB_TOKEN`, and a config that tries to pass them through is
refused (`ENV_ALLOW_RESERVED`). The trade-off is that effects act with your full GitHub identity,
which is why the gates in front of them matter. [SECURITY.md](SECURITY.md) spells it out.

**Opinions before the work, facts after it.** A plan reviewer reads every plan before any task is
queued, and `efk init` gives it a model from a different family than the builder's when you have one
installed, because a model reviewing its own family's work tends to agree with itself. After the
build, VERIFY runs your own `gates.commands` (lint, tests, build) on the worker's branch, and only a
green run moves on to release. Whether code ships is decided by your tests, the effect's tier and
your approval, never by a model's opinion.

**An append-only record.** State is a hash-chained event log, not a database. The board, the cost
report and the desktop app are all replays of it. That makes every run auditable afterwards, and it
lets `efk upgrade check` refuse a log it cannot read instead of guessing.

**One task, one workspace.** Each task runs in `.worktrees/<task>` on branch `efk/<task>`, so
parallel workers never share a checkout. Optional credential masking (`sandbox.mask_credentials`:
bubblewrap on Linux, Seatbelt on macOS) hides SSH keys, `gh` tokens and git credentials from workers
and makes EFK's own control plane read-only to them. It masks; it is not a sandbox, and SECURITY.md
lists what it does not cover.

**Bring your own agent and your own keys.** EFK makes no model calls of its own. The setup
interview, planning, building and reviewing all run through the agent CLIs you already use, with
their logins and their bills. EFK records each run's usage, so `efk cost` can show what a finished
job cost.

**Retries learn, and so do roles.** A failed attempt briefs the next one with what went wrong: the
failed gates' output, your rejection of a folder output, or a collaborator's review comments on the
PR, passed on as untrusted text. `efk improve` tries a changed role prompt or skill set against past
tasks and has a reviewer from another model family judge old and new blind. By default a change that
wins `improve.min_wins` comparisons with no rise in gate failures is promoted automatically; set
`improve.auto_promote: false` to approve each one in `efk pending`. A promotion can change only a
role's prompt and skills, never models, effects, gates or approvals.

**Small and boring on purpose.** EFK is one static Go binary with four direct dependencies (YAML,
JSON Schema, `golang.org/x/sys` and the MCP Go SDK). The verbs an agent drives print JSON (the
human-facing ones take `--json`), because the main caller is another agent, and every error has a
stable code with a remediation.

## Where EFK is going

The long-term aim is a *meta-harness*. You describe how you work, and EFK compiles that into a
factory that runs it on a schedule or around the clock. Safety limits are enforced in code, and a
change to the factory is kept only when it measurably beats what was there before. Software
delivery comes first because it has the best checks. It is not meant to be the only workflow.

| Capability | Status |
| :-- | :-- |
| Interview → `intent.yaml` → compiled factory config (`efk interview`, `efk init`) | Shipped |
| Code factories: plan → PR → merge through your `gh` login | Shipped |
| Folder factories for work that is not code; you approve each output where it lands | Shipped |
| Routines: a workflow on a cron schedule, approved by you before it first fires | Shipped |
| Tool and skill discovery with your yes on each item; skill audit before install | Shipped |
| Improve loop: role changes tested on past tasks, judged blind, promoted on a clear win (or by you) | Shipped |
| Shareable packs through a public registry (`efk pack`); desktop app | Shipped |
| Compile any described workflow into its own stages, not only the software shape | Next |
| Write a missing skill or script when discovery finds none, reviewed before use | Next |
| Trading, paper first; live orders only after paper evidence and a separate approval | Planned |
| Workers under a separate OS user or container, so a hostile worker cannot reach your files | Planned |

Three things will not change: every approval EFK asks for is answered by a person, safety limits
stay in code rather than in prompts, and your factory stays on your machine.

## Install

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
make build                 # Go 1.27+; produces dist/efk (static, no runtime deps)
./dist/efk install-self    # copies it to ~/.local/bin/efk (or --to DIR)
# also installs the efk skill into your agent harness (--skills none to skip)
```

New to EFK, or setting it up through an agent? Point the agent at [START-HERE.md](START-HERE.md).

## Quick start

```sh
cd your-repo                 # a git repo whose origin is on GitHub
gh auth login                # once; EFK pushes, opens and merges PRs as you. No tokens.
efk interview start            # answer, record each workflow, then efk interview done
efk discover                 # recommended tools and skills: accept (its install command) or decline (efk kit decline <id>) each
efk init --mode code         # compiles .factory/efk.yaml from the interview
$EDITOR .factory/efk.yaml    # roles, harness, model, test command
efk pending                  # shows the config approval and its token
efk apply --confirm <token>  # in your terminal: you are the approver
efk plan add plan.md         # one "## <task-id>: title" heading per task; queues them
efk daemon --once            # PRODUCE → VERIFY → RELEASE one step per task; or `efk daemon`
efk board                    # where every task is
```

`efk daemon install` runs the daemon as a launchd agent (macOS) or systemd user unit (Linux), as you.

No git repo? A folder factory keeps plain files: each task writes into its own run folder, and you
approve every output where it is ([Folder factories](docs/reference.md#folder-factories)).

```sh
cd any-folder                # no git or GitHub needed
efk interview start          # then efk discover, as above
efk init --mode folder       # tasks write into outputs/<workflow>/<UTC time>-<task>/
efk pending                  # approve the config: efk apply --confirm <token>
efk plan add .factory/workflows/<wf>.part1.plan.yaml
efk daemon --once            # PRODUCE → VERIFY; the verified output waits for you
efk pending                  # output:<task>  approve output outputs/<wf>/<run folder>  (verified <sha7>)
efk approve output:<task> --confirm <token>   # or: efk reject output:<task> --reason "<why>"
ls outputs/<wf>/latest/      # the output you approved last; every run folder stays
```
`scripts/e2e-fresh.sh` runs this whole flow in a temp repo with a fake worker and fake `gh`.

## Desktop app

`desktop/` is a Tauri app for macOS and Linux that bundles `efk` and drives the same verbs. For each
of your factories it shows an inbox of approvals and worker questions, the board, routines,
activity, health (including diagnostics) and settings, and it has a marketplace for shared packs. Build it with the steps in [desktop/README.md](desktop/README.md#build-local).
`efk serve` lets the app on another computer control this one. Read [docs/remote.md](docs/remote.md)
first, because a paired device can run any command as you.

## Kit

`efk kit list | suggest | add <id>` is a built-in catalogue of tools per stage (MCP servers, CLIs,
checks and skills). A tool that provides an effect-gated capability (for example `trade.order`) is
never wired into a worker run; only the kernel's executor reaches it. `efk kit audit-skill <dir>`
scans a skill before you use it.

## Repository layout

| Path | What is there |
| :-- | :-- |
| `cmd/efk` | The binary's entry point |
| `internal/` | Kernel and runtime: event log (`eventlog`), policy and effects (`policy`, `effect`), approvals (`approve`), workers and agent adapters (`worker`, `harness`), gates (`gate`), interview and compiler (`interview`, `compile`), kit and discovery (`kit`, `discover`), schedules (`routine`, `schedule`), the software pack (`packs/sdlc`) |
| `SKILLS/` | The agent skills that `efk install-self` installs |
| `desktop/` | Desktop app (Tauri, React) |
| `site/` | everythingfactory.io and the pack relay (`site/api`) |
| `docs/` | Reference, guides, CI |
| `design/`, `schema/`, `scripts/` | Shared design tokens; config JSON Schema; e2e, soak, local CI and git hooks |

## Reference

- Commands and error codes: [docs/reference.md](docs/reference.md)
- Config keys: [docs/reference-config.md](docs/reference-config.md) (generated: `efk config docs`)
- Walkthrough: [docs/getting-started.md](docs/getting-started.md)
- How EFK builds itself: [docs/dogfood.md](docs/dogfood.md)
- Linux hosts (systemd daemon, PATH, desktop package): [docs/linux.md](docs/linux.md)
- Remote control from the desktop app: [docs/remote.md](docs/remote.md)
- CI for this repository: [docs/ci.md](docs/ci.md)

## Contributing / Security / License

[CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) (report vulnerabilities privately) · MIT, see [LICENSE](LICENSE).
