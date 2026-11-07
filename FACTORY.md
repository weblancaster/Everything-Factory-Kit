# EFK factory
EFK builds itself through its own gates. Pipeline: PLAN -> PRODUCE -> VERIFY -> RELEASE.
Runtime state lives in `.factory/` in the main checkout only (ignored by git). Worktrees never run efk.
PM status view is `efk watch` (read-only, localhost), not a hand-written HTML file.
Source of truth for this factory: `factory/draft.yaml`. Change it, then run `scripts/factory-sync.sh`.

## Roles
- `tech-lead` (PLAN): writes the plan file. One task per sequenced task, one rubric criterion per plan AC.
- `engineer` (PRODUCE): builds in a worktree, opens a draft PR, writes `pr.json`, runs `gh pr ready`.
- `reviewer` (VERIFY): scores the rubric from the PR diff and tests, citing a test name or file:line.
- `releaser` (RELEASE): runs `efk release`; the release hook squash-merges the PR.

## Artifact contract
The engineer writes `.factory/artifacts/<run>/pr.json` = `{"number": 12, "branch": "efk/x", "head_sha": "<40 hex>"}`
and lists it in `result.json` artifacts, so the submit hash covers it.

## Gates
- L1 `pr-gates`: PR head equals `head_sha`, PR is OPEN, then a fresh clone of the branch runs
  `bun install --frozen-lockfile && bun run lint && bun run typecheck && bun test`.
- L2 rubric: the reviewer scores every criterion 1 or 0 with a non-empty citation.
- Tier: every engineer task is FOUNDER. Release needs the founder's yes (a typed challenge in a terminal).

## Retries
On attempt 2, the producer capsule now includes a scrubbed `Previous attempt` summary from the prior run (failed L1 checks, failed L2 citations, or the prior terminal error code if no verdict), and if the prior `pr.json` has a branch, `.factory/runs/<run>/continue.json` records it so build worktrees can continue from `origin/<branch>` when that remote branch still exists.

## Release
`factory/release.ts` squash-merges the PR only if its head equals `head_sha` and its base is `main`.
A stacked PR (base is not `main`) is refused with `BASE_NOT_MAIN` until the PM retargets it.
Every refusal and the merge result are written to `.factory/runs/<run>/release.log`.

## Rules
- Never edit `.factory/` by hand. Never merge outside `efk release`.
- Scope stays inside the plan. Work the plan did not name is a new plan.
