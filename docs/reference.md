# Reference

Pipeline (fixed): PLAN -> PRODUCE -> VERIFY -> RELEASE. State lives in `.factory/events.jsonl`; `board.json` is `replay(events)`.

Verbs: `init --from <draft>` · `validate <draft>` · `plan add <file>` · `approve <plan>` · `next --role <r> --json` · `submit <run>` · `verify <run> --verdict <file>` · `release <run>` · `board` · `resume` · `stats [--history]` · `audit` · `introspect [--since ISO] [--all]` · `improve [--since ISO] [--all]` · `watch [--port 4747] [--once]` · `run-loop --role <r> [--once]` · `doctor [--canary] [--adapter <n>]` · `exec <file> [args...]` · `render`.
Verbs: `init --from <draft>` · `validate <draft>` · `plan add <file>` · `approve <plan>` · `next --role <r> --json` · `submit <run>` · `verify <run> --verdict <file>` · `release <run>` · `board` · `resume` · `stats [--history]` · `watch [--port 4747] [--once]` · `run-loop --role <r> [--once]` · `doctor [--canary] [--adapter <n>]` · `exec <file> [args...]` · `render`.
Chat mode adds `--by-chat --quote "..."` on `approve` and `release` when `approval: chat` is enabled.
Errors are `{error_code, message, remediation}` JSON on stderr; exit 75 = `BOARD_LOCKED`. Add `--expect-version N` to a mutation to fail with `STATE_VERSION_CONFLICT` if the board moved.

Checks run with `EFK_ARTIFACTS_DIR`, `EFK_RUN_DIR`, `EFK_RUN_ID` set. Use `efk exec <file> [args...]` for `.ts`/`.js` check scripts. A draft is YAML or JSON; see `templates/draft.example.yaml` and `schema/efk.schema.json`.

`efk audit` scans FACTORY.md, role prompts, and plan descriptions for prompt debt findings. `efk introspect` summarizes run-level outcomes and failure clusters from event logs and verdict files, using check-signature cluster keys (`check:<id>: <signature>`) and excluding stale clusters by default after 3 later passing runs (`STALE_AFTER = 3`). `efk improve` turns hot clusters plus audit findings into a draft plan under `.factory/proposals/` and never auto-approves it; pass `--all` on either command to include stale clusters.

Retries are attempt-aware: attempt 2 capsules include a scrubbed summary of the previous attempt's failed L1 checks and failed L2 citations (or the prior error code when no verdict exists), and when the prior `pr.json` branch is present, `.factory/runs/<run>/continue.json` lets build worktrees continue from `origin/<branch>` if that remote branch still exists.

Roles with `requires_pr: true` (PRODUCE only) must list a valid `.factory/artifacts/<run>/pr.json` ({number>0, branch≠main, head_sha 40 lowercase hex}) in result.json or `submit` ends the attempt `RESULT_INVALID`; the check is offline, remote PR verification belongs in an L1 check.

Release outcomes reserve exit codes for every `release.command`: `0` = merged now (`released`), `10` = already merged externally (`released` with `merged_externally=true`; `MERGED_UNVERIFIED_HEAD` if verified head differs), `11` = head moved (`reverify`, task returns to `submitted`), any other non-zero = blocked with `RELEASE_HOOK_FAILED`.

## Harness adapters (v1-B)

`SKILL.md` interviews you into a draft; `seeds/` are starting points; `adapters/` holds presets (Pi, Antigravity, Claude Code, Codex; evidence in `adapters/README.md`). `efk run-loop` runs a role's `adapters.<n>.worker_cmd` headless: stdin `/dev/null`, own process group, SIGTERM then SIGKILL after `budgets.wall_sec` (attempt ends `CLAIM_EXPIRED`), env limited to that role's `env_allow` names. **Pull mode inherits the host harness env; `env_allow` does not apply** and `efk doctor` prints `WARN PULL_MODE_ENV_UNFILTERED`. `efk init` also renders `AGENTS.md` from `FACTORY.md` (`efk render` regenerates it). `efk doctor` may also print `WARN SAME_MODEL_FAMILY` and `WARN MODEL_FAMILY_UNKNOWN` from a simple model-name prefix heuristic (after the last `/`, lower-cased, stopping at the first `-` or `.`, so `gpt` vs `o3` is treated as split and aliases are not normalized).

### worker_cmd placeholders

`worker_cmd` supports five shell-quoted placeholders: `{root}`, `{capsule_path}`, `{run_dir}`, `{artifacts_dir}`, and `{model}`. Keep the adapter's `model:` as the single source for model-family checks in `efk doctor`; use `--model {model}` in the command rather than hardcoding the model twice.

## Known limit: the approval gate is not adversary-proof

`efk approve` (and `efk release` for tier FOUNDER) requires stdin and stdout to be TTYs and a typed-back random 6-word phrase. It stops accidental self-approval. An agent that can open a pty and read the challenge can pass it. Accepted by the founder 2026-11-06; stronger approval (keychain) is not planned.

Default mode is `approval: tty`.

Opt-in chat mode (`approval: chat`): `efk approve --by-chat --quote "..."` and `efk release <run> --by-chat --quote "..."` skip the phrase and trust the agent/operator to relay the human's words honestly; the quote hash is logged, and `approvals.json` records the quote text (founder decision 2026-11-07).
