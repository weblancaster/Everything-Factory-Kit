# CI

`.github/workflows/ci.yml` runs one job, `ci`, on GitHub's hosted `ubuntu-latest` for every pull
request and every push to `main`: `make lint test build docs-check`, then `make e2e`. `ci` is the
status check the `main` ruleset requires.

## Security

This repository is public, so CI runs only on GitHub-hosted runners. A pull request from a fork runs
the workflow file from its own branch, so a runner registered here on someone's own computer would
run a stranger's code on that computer, as its user. `internal/ciworkflow` fails the build when any
workflow names a runner other than a literal GitHub-hosted label, uses `pull_request_target` or
`workflow_run`, widens the token beyond `contents: read`, sets `continue-on-error`, or uses an action
that is not pinned to a commit SHA.

Repository settings that go with it, set by the owner: no self-hosted runners registered; Actions
requires approval for every outside contributor's workflow run; secret scanning and push protection
are on.

## When Actions cannot run

GitHub-hosted runners are free for public repositories. If Actions cannot run at all, run the same
gates on a machine you trust with `scripts/local-ci.sh run <pr>` ([local-ci.md](local-ci.md)). It
runs pull requests from branches of this repository only, never a fork's. An EFK factory counts that
`local-ci` status in place of a red `ci` only when `.factory/efk.yaml` sets
`sdlc.check_fallbacks: {ci: local-ci}`.
