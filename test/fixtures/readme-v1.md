# Everything-Factory-Kit
[![CI](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml/badge.svg)](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml)

Portable agent factory: SKILL.md interview + deterministic `efk` CLI (Bun/TypeScript).
v1-A is the engine: pull mode, no model client, no network.

## Install

```sh
git clone <repo-url>
cd Everything-Factory-Kit
bun install && bun link
```

Then run `efk --help`. See [docs/getting-started.md](docs/getting-started.md) for a full zero-to-release walkthrough.

Pipeline (fixed): PLAN -> PRODUCE -> VERIFY -> RELEASE. State lives in `.factory/events.jsonl`; `board.json` is `replay(events)`.

Verbs: `init [--from <draft>]` · `validate [draft]` · `plan add <file>` · `plan review <plan_id> [--allow-unknown-author]` · `approve <plan>` · `next --role <r> --json` · `submit <run>` · `verify <run> --verdict <file>` · `release <run>` · `board` · `resume` · `stats [--history]` · `audit` · `introspect [--since ISO] [--all]` · `improve [--since ISO] [--all]` · `watch [--port 4747] [--once]` · `run-loop --role <r> [--once]` · `doctor [--canary] [--adapter <n>]` · `exec <file> [args...]` · `render`.
Errors are `{error_code, message, remediation}` JSON on stderr; exit 75 = `BOARD_LOCKED`. Add `--expect-version N` to a mutation to fail with `STATE_VERSION_CONFLICT` if the board moved.

Checks run with `EFK_ARTIFACTS_DIR`, `EFK_RUN_DIR`, `EFK_RUN_ID` set. Use `efk exec <file> [args...]` for `.ts`/`.js` check scripts. A draft is YAML or JSON; see `templates/draft.example.yaml` and `schema/efk.schema.json`.

Retries are attempt-aware: attempt 2 capsules include a scrubbed summary of the previous attempt's failed L1 checks and failed L2 citations (or the prior error code when no verdict exists), and when the prior `pr.json` branch is present, `.factory/runs/<run>/continue.json` lets build worktrees continue from `origin/<branch>` if that remote branch still exists.

Roles with `requires_pr: true` (PRODUCE only) must list a valid `.factory/artifacts/<run>/pr.json` ({number>0, branch≠main, head_sha 40 lowercase hex}) in result.json or `submit` ends the attempt `RESULT_INVALID`; the check is offline, remote PR verification belongs in an L1 check.

Release outcomes reserve exit codes for every `release.command`: `0` = merged now (`released`), `10` = already merged externally (`released` with `merged_externally=true`; `MERGED_UNVERIFIED_HEAD` if verified head differs), `11` = head moved (`reverify`, task returns to `submitted`), `12` = conflicts with base (`rebuild`, task requeued with `MERGE_CONFLICT`), any other non-zero = blocked with `RELEASE_HOOK_FAILED`.

## Harness adapters (v1-B)

`SKILL.md` interviews you into a draft; `seeds/` are starting points; `adapters/` holds presets (Pi, Antigravity, Claude Code, Codex; evidence in `adapters/README.md`). `efk run-loop` runs a role's `adapters.<n>.worker_cmd` headless: stdin `/dev/null`, own process group, SIGTERM then SIGKILL after `budgets.wall_sec` (attempt ends `CLAIM_EXPIRED`), env limited to that role's `env_allow` names. **Pull mode inherits the host harness env; `env_allow` does not apply** and `efk doctor` prints `WARN PULL_MODE_ENV_UNFILTERED`. `efk init` also renders `AGENTS.md` from `FACTORY.md` (`efk render` regenerates it).

## Examples

Runnable references in `examples/<dir>/` (factory.yaml, plan.yaml, checks, pass/fail fixtures). Release is `true` in all of them: draft-only.

| Dir | Who it is for | Check |
| :-- | :-- | :-- |
| `software` | Teams shipping code | tests pass, no `.env` added in the patch |
| `content-marketing` | Teams publishing researched posts | 300-1500 words, cites resolve, no banned phrase |
| `customer-support` | Support teams with refund tickets | reply short, names customer, no unapproved `$`, only `support@` |
| `sales-outreach` | Sales teams sending first-touch emails | 120 words max, unsubscribe line, company named, no `{{` |
| `research-report` | Analysts who must show sources | every claim has a URL and a quote found in the report |
| `data-analytics` | Analytics teams publishing readouts | header matches, no empty cells, key numbers in the CSV |

## Watching the factory

Run `efk watch` to open a read-only local view of the PLAN -> PRODUCE -> VERIFY -> RELEASE pipeline.

- Default URL: `http://127.0.0.1:4747`
- Change port: `efk watch --port 4800`
- Snapshot JSON (for scripts/tests): `efk watch --once`

The watch UI is read-only and localhost-only (`127.0.0.1` bind).

## Dogfood

EFK builds itself through its own factory: see `docs/dogfood.md`.

## Known limit: the approval gate is not adversary-proof

`efk approve` (and `efk release` for tier FOUNDER) requires stdin and stdout to be TTYs and a typed-back random 6-word phrase. It stops accidental self-approval. An agent that can open a pty and read the challenge can pass it. Accepted by the founder 2026-11-06; stronger approval (keychain) is not planned.

## Dev

`bun run lint && bun run typecheck && bun test && bun run build`
