# Local CI fallback

GitHub Actions stops starting jobs when the account's payment fails or its spending limit is hit. The job ends in about 1 s with no steps and this annotation:

```
The job was not started because recent account payments have failed or your
spending limit needs to be increased
```

`scripts/local-ci.sh` runs the same gates on the owner's always-on machine (macOS or Linux) and posts the result as a GitHub commit status named **`local-ci`**. It needs only your `gh auth login`; it uses the Statuses API, not Actions, so billing does not block it. Install it on one machine only; the status description names the host that ran it.

## Gates

`make lint test build docs-check e2e desktop-check`, in that order, in a fresh detached worktree of the commit. The first failure stops the run and names the gate. Logs: `~/.efk/local-ci/logs/<sha12>.log`.

## Use

| Command | Effect |
|---|---|
| `scripts/local-ci.sh run <pr>` | Run once for a PR head (or pass a SHA) |
| `scripts/local-ci.sh sweep` | Run for each open PR head and `main` that has no `local-ci` status and whose Actions `ci` check is not passed, queued or running |
| `scripts/local-ci.sh install` | Run `sweep` every 10 min from this checkout: launchd agent `dev.efk.local-ci` on macOS, systemd user timer `dev.efk.local-ci.timer` on Linux; log `~/.efk/local-ci/sweep.log` |
| `scripts/local-ci.sh uninstall` | Remove the agent or timer |

`install` records the `PATH` of the shell that runs it, so run it from a plain login shell with `go`, `bun`, `cargo` and `gh` on `PATH`, not from inside an agent's terminal. The agent runs the script in this checkout; keep the checkout on `main`.

When Actions works, `sweep` skips every commit whose `ci` check passed or is running, so the fallback costs nothing. When Actions is blocked, every PR gets a `local-ci` status within about 10 minutes of a push.

Tests: `sh scripts/local-ci_test.sh` (also run by `make test`).

## Linux

`install` writes `~/.config/systemd/user/dev.efk.local-ci.service` (oneshot, nice 10, stopped after 4 h) and `dev.efk.local-ci.timer` (2 min after boot, then every 10 min), enables the timer and sweeps right away. To keep sweeping while you are logged out, enable lingering once: `loginctl enable-linger "$USER"` (check: `loginctl show-user "$USER" -p Linger` prints `Linger=yes`).

```sh
systemctl --user list-timers dev.efk.local-ci.timer   # last and next sweep
systemctl --user status dev.efk.local-ci.service      # result of the last sweep
systemctl --user start dev.efk.local-ci.service       # sweep now
```

A sweep stopped by the 4 h limit or by `uninstall` marks the commit it was testing `error` ("interrupted"). Sweeps skip commits that already have a `local-ci` status, so rerun that one with `scripts/local-ci.sh run <pr>`.

## Reading a PR

The Actions workflow falls back to a self-hosted runner on its own ([ci.md](ci.md)), so the `ci` check is the one to read. `local-ci` is for when Actions cannot start any job, self-hosted included. It runs on the owner's machine, so it is as trustworthy as that machine; it does not replace hosted CI for public contributions. An EFK factory counts `local-ci` in place of a red `ci` only when its `.factory/efk.yaml` sets `sdlc.check_fallbacks: {ci: local-ci}`.
