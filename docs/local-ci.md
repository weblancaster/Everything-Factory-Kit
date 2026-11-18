# Local CI fallback

GitHub Actions stops starting jobs when the account's payment fails or its spending limit is hit. The job ends in about 1 s with no steps and this annotation:

```
The job was not started because recent account payments have failed or your
spending limit needs to be increased
```

`scripts/local-ci.sh` runs the same gates on this Mac and posts the result as a GitHub commit status named **`local-ci`**. It needs only your `gh auth login`; it uses the Statuses API, not Actions, so billing does not block it.

## Gates

`make lint test build docs-check e2e desktop-check`, in that order, in a fresh detached worktree of the commit. The first failure stops the run and names the gate. Logs: `~/.efk/local-ci/logs/<sha12>.log`.

## Use

| Command | Effect |
|---|---|
| `scripts/local-ci.sh run <pr>` | Run once for a PR head (or pass a SHA) |
| `scripts/local-ci.sh sweep` | Run for each open PR head and `main` that has no `local-ci` status and whose Actions `ci` check is not passed, queued or running |
| `scripts/local-ci.sh install` | launchd agent `dev.efk.local-ci` runs `sweep` every 10 min; log `~/.efk/local-ci/sweep.log` |
| `scripts/local-ci.sh uninstall` | Remove the agent |

When Actions works, `sweep` skips every commit whose `ci` check passed or is running, so the fallback costs nothing. When Actions is blocked, every PR gets a `local-ci` status within about 10 minutes of a push.

## Reading a PR

A PR is green when **either** the Actions `ci` check or the `local-ci` status is `success`. `local-ci` runs on the owner's machine, so it is as trustworthy as that machine; it does not replace hosted CI for public contributions.
