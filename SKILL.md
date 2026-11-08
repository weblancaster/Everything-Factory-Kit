---
name: efk-factory-interview
description: Use when a user wants an agent factory for their domain. Interviews them, writes a draft, validates it, runs `efk init`, and proves it with a smoke task.
---
# EFK factory interview

You turn a short interview into a working `efk` factory. The pipeline is fixed: PLAN -> PRODUCE -> VERIFY -> RELEASE. You choose the roles, checks, rubric and budgets; `efk` enforces them.

Never write secret values anywhere. Env allowlists hold variable NAMES only (`ANTHROPIC_API_KEY`, never its value).

## Step 1: Install check

Run `efk --help`. If that fails, try `~/.bun/bin/efk --help`, because agent shells often lack `~/.bun/bin` on PATH. If that also fails, run `bun <efk-checkout>/src/cli.ts --help` (ask the user where they cloned the kit). If neither works, send the user to docs/getting-started.md#install and stop. Run `efk doctor` later, not now.

## Step 2: Interview

Ask one group at a time; propose a default from the closest seed (`seeds/software.yaml`, `seeds/research-decision.yaml`, `seeds/content.yaml`) and let the user edit it. Seeds are starting points, never answers.

After proposing a seed, show the closest `examples/<dir>/README.md` as a worked reference.

Collect all of:
1. Industry / domain, in one sentence.
2. Roles and their stage. Exactly 1 PLAN, 1 to 3 PRODUCE, at least 1 VERIFY, at least 1 RELEASE. Never more than 3 PRODUCE roles.
3. Artifacts each role produces (file names under `.factory/artifacts/<run>/`).
4. At least 1 deterministic check: a command that exits 0 on pass. Offer to write the script file.
5. L2 rubric criteria (what a reviewer scores 1 or 0 with a citation) plus 2 to 3 scored examples: one passing, one failing, with the reason.
6. Tier escalation rules: which role, artifact glob or check forces REVIEWED or FOUNDER.
7. Budgets: `wall_sec` (worker timeout), `claim_ttl_sec` (claim expiry), `max_active_runs`.
8. Env allowlists by role: variable names each role's worker may see (run-loop only).
9. Release command (what actually ships; may be `true` while testing).
10. Which harness runs workers: a preset from `adapters/` (Pi, Antigravity, Claude Code, Codex; merge its `adapters:` block and set `roles[].adapter`), or pull mode.

Tell the user in pull mode the host harness's full environment is visible to the worker; env allowlists do not apply there (`efk doctor` warns `PULL_MODE_ENV_UNFILTERED`).

## Step 3: Validate loop

Write the answers to `draft.yaml` (shape: `templates/draft.example.yaml`). Run `efk validate draft.yaml`. On an error, read `error_code` and `remediation`, fix the draft, run again. Repeat until it prints `{"ok":true}`. Do not call `efk init` before that.

## Step 4: Init

Run `efk init --from draft.yaml`. This writes `.factory/`, `FACTORY.md` and `AGENTS.md`. Then `efk doctor` and show the user any WARN or ERROR lines. If a role uses a run-mode adapter, offer `efk doctor --canary` (needs the harness's credentials).

## Step 5: Smoke task

Write a one-task plan, `efk plan add plan.yaml`, then choose approval path from the factory config: default is terminal (`approval: tty`) so ask the user to run `efk approve <plan_id>` themselves in a terminal (typed phrase; never pass it yourself). Offer `efk approve <plan_id> --by-chat --quote "..."` only when the factory is `approval: chat` and the user typed a clear yes in chat. Then run it end to end: `efk next --role <producer> --json` (or `efk run-loop --role <producer>`), `efk submit`, `efk next --role <verifier>`, `efk verify`, `efk release`. Report the final task status from `efk board`. If it is not `released`, say which step failed and why.
