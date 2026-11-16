# Dogfood: EFK builds itself

EFK's own factory runs from the main checkout with the Go binary (`efk`), state in `.factory/`
(never committed). Plans and history stay local (`plans/`, `factory/history/` are git-ignored).

## The loop

1. The human adds a plan: `efk plan add plans/<file>.md`.
2. `efk daemon` (installed with `efk daemon install`) creates `.worktrees/<task>` on `efk/<task>`,
   runs the engineer harness there, records `result.json`.
3. EFK runs `gates.commands` (`make lint test build docs-check`) on the branch.
4. `gh.pr_create` pushes and opens the PR with the human's `gh` login; `git.merge_pr` waits in
   `efk pending` at tier REVIEWED/HUMAN until the human approves in a terminal.

## Where the human's yes is recorded

`approval_recorded` events in `.factory/events.jsonl` (hash-chained; `efk verify-log`).

## Migrating a v2 (TypeScript) factory

`efk import-v2 --from <old .factory> --to <new dir>` replays a v2 log into the Go format. Keep the
old directory as `.factory-v2-archive/` (git-ignored).
