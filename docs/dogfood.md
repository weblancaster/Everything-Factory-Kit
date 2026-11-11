# Dogfood: EFK builds itself

EFK's own work runs through an efk factory. The factory source is `factory/draft.yaml`; `FACTORY.md` and `AGENTS.md` are generated from it and committed. Runtime state (`.factory/`) is never committed.

## One board, one place

Runtime state lives only in the main checkout, `/Users/michaellancaster/Code/Everything-Factory-Kit`. Worktrees build code and open PRs; they never run efk state commands.

## The loop

| Step | Who | Verb |
| :-- | :-- | :-- |
| Write the plan | PM (tech-lead) | `efk plan add <plan.yaml>` |
| Approve the plan | Founder says yes; PM runs it | `scripts/efk-tty.py approve <plan> --answer-from-prompt` |
| Claim a task | Engineer | `efk next --role engineer --json` |
| Build, draft PR, `pr.json`, `gh pr ready` | Engineer | `efk submit <run>` |
| Check the PR | efk | L1 `factory/checks/pr-gates.ts` runs inside `verify` |
| Score the rubric | Reviewer (QA) | `efk verify <run> --verdict <file>` |
| Merge | Founder says yes; PM runs it | `scripts/efk-tty.py release <run> --answer-from-prompt` |

`pr.json` is `{"number", "branch", "head_sha"}` in `.factory/artifacts/<run>/`. A push after it is written changes the PR head and fails both the gate and the release.

## Where the founder's yes is recorded

The founder answers yes/no ("start this?", "ship this?"). Approval is TTY by default; chat approval is only where a factory opts in (`approval: chat`, founder 2026-11-07). In TTY mode, each yes is a typed challenge, so it lands in `.factory/events.jsonl` as `plan_approved` and `released`, and `approvals.json` keeps the challenge hash. In chat mode, events record `approved_via: "chat"` and the quote hash, and `approvals.json` stores the quote text. The PM quotes the founder's message in the plan file's `APPROVAL:` line.

## Known limit

`scripts/efk-tty.py` types the challenge back for whoever runs it, so an agent can pass the approval gate. The founder accepted this on 2026-11-06. The record of the yes is therefore the PM's `APPROVAL:` line plus the events, not the phrase itself. Use the helper only after an explicit yes.

## Release

`factory/release.ts` squash-merges only when the PR head equals `head_sha` and the base is `main`. A stacked PR is refused with `BASE_NOT_MAIN` until its parent merges and the PM runs `gh pr edit <n> --base main`. Results and refusals go to `.factory/runs/<run>/release.log`.

After a successful release (exit 0 `MERGED` or exit 10 `ALREADY_MERGED`), `factory/release.ts` runs `factory/close-superseded.ts` to automatically close open PRs left behind by prior attempts of the released task with an explanatory comment, leaving the active attempt's PR and branches untouched. You can also inspect candidates manually without closing anything by running `bun factory/close-superseded.ts --dry-run` (or `--task <task_id>` to filter to a single task).


## Changing the factory

Edit `factory/draft.yaml`, merge it, then in the main checkout run `scripts/factory-sync.sh`. It refuses while any task is `claimed` or `submitted`. It runs `efk apply` to update `.factory/efk.yaml`, role prompts, check files, and generated docs without resetting the board or wiping history.

