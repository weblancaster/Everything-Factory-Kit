# CI

`.github/workflows/ci.yml` runs `make lint test build docs-check` and `make e2e`. It runs on GitHub's hosted Linux first and moves to the owner's machine only when GitHub does not start the hosted job.

| Check | Runs on | Does |
|---|---|---|
| `ci-github` | `ubuntu-latest` (GitHub-hosted) | The gates, on every push to `main` and every PR |
| `ci` | `ubuntu-latest` when `ci-github` started, else the self-hosted runner with label `efk-ms-a2` | Green when `ci-github` passed. When `ci-github` never started (Actions minutes or spending limit reached, failed payment, hosted outage), runs the same gates on the self-hosted runner. Red in every other case. |

Read `ci`. A `ci-github` that started and failed a gate does not fall back: a red gate stays red.

While GitHub refuses hosted jobs, `ci-github` turns red in about 1 s with no steps and the annotation "The job was not started because recent account payments have failed or your spending limit needs to be increased". An EFK factory that merges these PRs needs `sdlc.check_fallbacks: {ci-github: ci}` in `.factory/efk.yaml`, because EFK requires every check on a PR to be green. The `ci` check appears a second or two after `ci-github` fails; EFK treats `ci-github` as pending for up to 2 minutes while its fallback check has not appeared yet, so it does not fail the merge in that gap.

The fallback needs the runner online. When it is offline, `ci` waits in `queued` until it returns (GitHub's queue limit for self-hosted jobs; unverified, roughly 24 h). A cancelled or superseded run ends `ci` red within seconds without running gates.

## Emergency: runner unavailable while GitHub refuses hosted jobs

1. Map both checks to the manual fallback in `.factory/efk.yaml`, then apply it (`efk pending`, then `efk apply --confirm <token>`, typed by the owner):
   ```yaml
     check_fallbacks:
       ci-github: local-ci
       ci: local-ci
   ```
2. Run the gates for each PR on any machine with this checkout: `scripts/local-ci.sh run <pr>`. A green `local-ci` then satisfies both a red `ci-github` and a queued `ci`.
3. When the runner is back, restore `check_fallbacks: {ci-github: ci}` the same way.

Health: `systemctl --user is-active efk-actions-runner.service`, `du -sh ~/actions-runner/efk/_work` (job workspace; the runner reuses it per repository). The runner updates itself when GitHub publishes a new version.

## Runner (Linux, systemd user service)

| Item | Value |
|---|---|
| Directory | `~/actions-runner/efk` |
| Name / labels | `michaellancaster-MS-A2` / `self-hosted, Linux, X64, efk-ms-a2` |
| Service | `~/.config/systemd/user/efk-actions-runner.service`, runs `bin/runsvc.sh` (nice 10, `background.slice`) |
| PATH for jobs | `~/actions-runner/efk/.path` = system PATH; `actions/setup-go` installs Go per job |
| Go caches | The owner's `~/.cache/go-build` and `~/go/pkg/mod`, kept on disk between jobs. `actions/setup-go` restores and saves its cache only on GitHub-hosted runners (`cache: ${{ runner.environment == 'github-hosted' }}`). On this runner a save uploaded the whole build cache, 3.8 GB at about 4 MB/s, which pushed `ci` close to its 20-minute timeout |
| Keeps running while logged out | `loginctl enable-linger "$USER"` (check: `Linger=yes`) |

```sh
systemctl --user status efk-actions-runner.service
journalctl --user -u efk-actions-runner.service -f
gh api repos/weblancaster/Everything-Factory-Kit/actions/runners -q '.runners[] | "\(.name) \(.status)"'
```

Remove:
```sh
systemctl --user disable --now efk-actions-runner.service
cd ~/actions-runner/efk && ./config.sh remove --token "$(gh api -X POST repos/weblancaster/Everything-Factory-Kit/actions/runners/remove-token -q .token)"
rm ~/.config/systemd/user/efk-actions-runner.service && systemctl --user daemon-reload
```

## Security

The runner executes workflow code from any branch of this repository as the owner's OS user, with that user's files and `gh` login (scopes `repo`, `workflow`). Most branches here are written by EFK's LLM workers, so a worker-authored change to a workflow or a `make` target runs with those rights when the fallback fires. Keep the repository private and the runner registered to this repository only. Never register it to a public repository.

## local-ci

`scripts/local-ci.sh` ([local-ci.md](local-ci.md)) is a manual fallback that posts a `local-ci` commit status without Actions. Its timer `sweep` skips any commit whose `ci` check passed or is queued or running; `run <pr>` does not.

<!-- probe: kanban completion-contract negative test; PR will be closed unmerged -->
