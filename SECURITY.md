# Security policy

Please report vulnerabilities privately through GitHub private vulnerability reporting.

EFK's CLI holds no keys and makes no network calls itself; it runs the commands you configure (workers, checks, release), which may.

Known approval-gate limit: [docs/reference.md](docs/reference.md#known-limit-the-approval-gate-is-not-adversary-proof).

## GitHub credentials (Go kernel)

EFK takes **no GitHub tokens** (no `GH_TOKEN`, `GH_MERGE_TOKEN`, `GH_PR_TOKEN`). Branch push, PR
creation and merge are EFK effects (`gh.pr_create`, `git.merge_pr`) that run `git`/`gh` from the
EFK process with the user's ambient login (`gh auth login`, git credential helper). Each effect
preflights `gh auth status` and fails with `GH_AUTH_MISSING` (remediation: `gh auth login`).

Workers never receive `GH_*`/`GITHUB_TOKEN` (dropped even if a role allowlists them) and run with
`GH_CONFIG_DIR` pointed at an empty per-run directory, so `gh` inside a worker is logged out.

**Trade-off:** the effects act with the user's full GitHub identity rather than a narrowly scoped
token, so EFK's approval gates (policy tiers, `pr-gates`, `--match-head-commit`) are the only
guard on what is pushed/merged. Workers are not an OS sandbox: a worker running as the same OS user
could still read the user's keyring or `~/.config/gh` directly. Run untrusted harnesses under a
separate OS user or container if that matters to you.
