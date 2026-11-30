# Contributing

## Prerequisites

- Go 1.27+
- git, python3 (for `scripts/efk-tty.py` in the e2e script)
- macOS or Linux

## Development gates

Run before opening or updating a PR:

```sh
make lint test build docs-check
make e2e
```

No git command that a Go test starts inherits the git variables that name a repository (`GIT_DIR`,
`GIT_INDEX_FILE`, ...). Git exports some of them to hooks, and a test run that had one would commit,
add remotes and add worktrees in that repository instead of in the test's own temp repo.
`internal/cli` and `internal/packs/sdlc` drop them in `TestMain` (see
`internal/cli/gitenv_test.go`); `internal/discover` builds the environment of each git it starts
without them (`gitIn` in `domains_test.go`). A package whose tests start git does the same.

## Local git hooks

`scripts/hooks/install.sh` installs thin `post-merge` and `post-rewrite` wrappers into
`$(git rev-parse --git-common-dir)/hooks` that exec the tracked `scripts/hooks/post-merge.sh`.
It replaces hooks it wrote (marker `efk-hook-wrapper`) and the legacy inline hook (marker
`[efk hook]`) without prompting; any other existing hook is refused unless you pass `--force`.

On `main` the hook rebuilds and installs the efk CLI (as before), then, if
`desktop/ design/ cmd/ internal/ SKILLS/ go.mod go.sum Makefile scripts/hooks/` changed since
`ORIG_HEAD` (or `ORIG_HEAD` is missing), rebuilds EFK.app in the background in a detached worktree
at `<git-common-dir>/efk-desktop-build` and installs it to `${EFK_DESKTOP_INSTALL_DIR:-/Applications}`.
Log: `<git-common-dir>/efk-hook-desktop.log`. Set `EFK_HOOK_SKIP_DESKTOP=1` to skip; it also skips
when `go`, `bun` or `cargo` is missing. A running EFK is not killed; restart it to pick up the build.

On Linux the hook skips the path filter: every update of `main` builds the `.deb` in the background, installs the
app without sudo into `~/.local/lib/efk-desktop` and runs `install-self --to ~/.efk/bin --restart-daemons` from it
(it also needs `dpkg-deb`). See [docs/dogfood.md](docs/dogfood.md#keeping-the-desktop-app-and-the-daemons-efk-current).
The hook never fails the git operation. Tests: `make hook-test` (also run by `make test`). The factory daemon also runs the hook after EFK merges; see [docs/dogfood.md](docs/dogfood.md#keeping-the-desktop-app-and-the-daemons-efk-current).

## Pull request rules

- One change per PR. Include tests with every behavior change (red first, then green).
- New dependencies need a justification in the PR; the allowed set is in go.mod.
- Keep CI green before requesting review.

## How EFK builds itself

See [docs/dogfood.md](docs/dogfood.md).
