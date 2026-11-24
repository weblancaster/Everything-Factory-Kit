# Agent instructions

This repo is EFK itself: a Go module (`cmd/efk`, `internal/...`). Read `FACTORY.md` for how the factory runs.

- Build and test: `make lint test build docs-check` (tests run with `-race`), `make e2e`.
- Config keys are documented from the schema: after changing `internal/config/factory.v2.schema.json`
  run `go run ./cmd/efk config docs > docs/reference-config.md`.
- Every new error code needs a remediation in `internal/efkerr`.
- Linux hosts (systemd user daemon, the env EFK passes to gates and workers, desktop `.deb`): `docs/linux.md`.
  Update it in the same change when you touch the code it cites.
- Inside a worker run: commit on your branch, never push, never run `gh`; write `result.json` where the capsule says.
- Never approve anything on the human's behalf; approvals are typed by the human (`efk pending` shows them).
