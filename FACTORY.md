# EFK factory
EFK builds itself through its own gates. Pipeline: PLAN -> PRODUCE -> VERIFY -> RELEASE.
Runtime state lives in `.factory/` in the main checkout only (ignored by git). Worktrees never run efk.
PM status view is `efk watch` (read-only, localhost), not a hand-written HTML file.
Source of truth for this factory: `.factory/config/factory.yaml`. Change it, merge, then run `efk apply` in the main checkout.

## Roles
- `tech-lead` (PLAN): writes the plan file. One task per sequenced task, one rubric criterion per plan AC.
- `engineer` (PRODUCE): builds in a worktree, opens a draft PR, writes `pr.json`, runs `gh pr ready`.
- `reviewer` (VERIFY): scores the rubric from the PR diff and tests, citing a test name or file:line.
- `releaser` (RELEASE): runs `efk release`; the release hook squash-merges the PR.

## Artifact contract
The engineer writes `.factory/artifacts/<run>/pr.json` = `{"number": 12, "branch": "efk/x", "head_sha": "<40 hex>"}`
and lists it in `result.json` artifacts, so the submit hash covers it.

## Gates
- L1 `pr-gates`: gate the PR's current head (`gh pr view`), require PR OPEN on base `main`, then clone/checkout that head and run
  `bun install --frozen-lockfile && bun run lint && bun run typecheck`, then `bun test`.
  When PR tests fail and print `(fail) ...` names, the gate re-runs those names on `origin/main`; if all reproduce it logs `BASELINE_RED` and exits 13. Otherwise it logs `GATES_FAIL` and exits 1.
  On pass it writes `.factory/runs/<run>/verified-head.json` with the gated head.
- L2 rubric: the reviewer scores every criterion 1 or 0 with a non-empty citation.
- Tier: every engineer task is HUMAN. Release needs the human's yes, given in the AI session (`approval: chat`): the AI relays the exact words with `--quote` and the `efk pending` token with `--confirm`.

## Retries
On attempt 2, the producer capsule now includes a scrubbed `Previous attempt` summary from the prior run (failed L1 checks, failed L2 citations, or the prior terminal error code if no verdict), and if the prior `pr.json` has a branch, `.factory/runs/<run>/continue.json` records it so build worktrees can continue from `origin/<branch>` when that remote branch still exists.

## Release
`factory/release.ts` uses the verified head from `.factory/runs/<run>/verified-head.json` (fallback: `pr.json` head), and only squash-merges OPEN PRs on base `main` with `--match-head-commit`.
A stacked PR (base is not `main`) is refused with `BASE_NOT_MAIN` until the PM retargets it.
Every refusal and merge outcome is written to `.factory/runs/<run>/release.log`.

Release outcomes reserve exit codes for every `release.command`: `0` = merged now; `10` = already merged (`released`, `merged_externally=true`); `11` = head moved (`reverify`, task goes back to `submitted`); `12` = conflicts with base; rebuild; any other non-zero = `blocked` with `RELEASE_HOOK_FAILED`.

## Rules
- Never edit `.factory/` by hand outside `.factory/config/`. Never merge outside `efk release`.
- Scope stays inside the plan. Work the plan did not name is a new plan.
