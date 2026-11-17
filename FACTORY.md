# EFK factory
EFK builds itself through its own gates. Pipeline: PLAN -> PLAN_REVIEW -> PRODUCE -> VERIFY -> RELEASE.
Runtime state lives in `.factory/` in the main checkout only (ignored by git). Config: `.factory/efk.yaml`;
changes take effect only after a human runs `efk apply`.

## Roles
- `engineer` (PRODUCE): one harness run per task in `.worktrees/<task>` on branch `efk/<task>`.
  Commit there; never push. Write `result.json` = `{"summary": "...", "branch": "efk/<task>"}`; `efk submit` (or the daemon) records it.

## Gates
- `gates.commands` (e.g. `make lint test build docs-check`) run by EFK on the worker's branch, never by the worker.
- `sdlc.pr_gates`: before merging, the PR must be OPEN, on an allowed base, with green checks; merges use `--match-head-commit`.

## Release
EFK effects, run with the human's ambient `gh` login (no tokens): `gh.pr_create` pushes the branch and opens the PR;
`git.merge_pr` squash-merges at its configured tier (REVIEWED/HUMAN wait in `efk pending`).

## Rules
- Never edit `.factory/` by hand except `.factory/efk.yaml`. Never merge outside `efk release`.
- Scope stays inside the task. Work the plan did not name is a new plan.
