# Everything-Factory-Kit

Portable agent factory: SKILL.md interview + deterministic `efk` CLI (Bun/TypeScript).
v1-A is the engine: pull mode, no model client, no network.

Pipeline (fixed): PLAN -> PRODUCE -> VERIFY -> RELEASE. State lives in `.factory/events.jsonl`; `board.json` is `replay(events)`.

Verbs: `init --from <draft>` · `validate <draft>` · `plan add <file>` · `approve <plan>` · `next --role <r> --json` · `submit <run>` · `verify <run> --verdict <file>` · `release <run>` · `board` · `resume` · `run-loop --role <r> [--once]` · `doctor [--canary] [--adapter <n>]` · `render`.
Errors are `{error_code, message, remediation}` JSON on stderr; exit 75 = `BOARD_LOCKED`. Add `--expect-version N` to a mutation to fail with `STATE_VERSION_CONFLICT` if the board moved.

Checks run with `EFK_ARTIFACTS_DIR`, `EFK_RUN_DIR`, `EFK_RUN_ID` set. A draft is YAML or JSON; see `templates/draft.example.yaml` and `schema/efk.schema.json`.

## Harness adapters (v1-B)

`SKILL.md` interviews you into a draft; `seeds/` are starting points; `adapters/` holds presets (Pi, Antigravity; evidence in `adapters/README.md`). `efk run-loop` runs a role's `adapters.<n>.worker_cmd` headless: stdin `/dev/null`, own process group, SIGTERM then SIGKILL after `budgets.wall_sec` (attempt ends `CLAIM_EXPIRED`), env limited to that role's `env_allow` names. **Pull mode inherits the host harness env; `env_allow` does not apply** and `efk doctor` prints `WARN PULL_MODE_ENV_UNFILTERED`. `efk init` also renders `AGENTS.md` from `FACTORY.md` (`efk render` regenerates it).

## Known limit: the approval gate is not adversary-proof

`efk approve` (and `efk release` for tier FOUNDER) requires stdin and stdout to be TTYs and a typed-back random 6-word phrase. It stops accidental self-approval. An agent that can open a pty and read the challenge can pass it. Accepted by the founder 2026-11-06; stronger approval (keychain) is not planned.

## Dev

`bun run lint && bun run typecheck && bun test && bun run build`
