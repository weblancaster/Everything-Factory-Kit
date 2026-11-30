# Dogfood: EFK builds itself

EFK's own factory runs from the main checkout with the Go binary (`efk`), state in `.factory/`
(never committed). Plans and history stay local (`plans/`, `factory/history/` are git-ignored).

## The loop

1. The human adds a plan: `efk plan add plans/<file>.md`.
2. `efk daemon` (installed with `efk daemon install`) creates `.worktrees/<task>` on `efk/<task>`,
   runs the engineer harness there, records `result.json`.
3. EFK runs `gates.commands` (`make lint test build docs-check`) on the branch.
4. `gh.pr_create` pushes and opens the PR with the human's `gh` login; `git.merge_pr` waits in
   `efk pending` at tier REVIEWED/HUMAN until the human approves in a terminal.

## Where the human's yes is recorded

`approval_recorded` events in `.factory/events.jsonl` (hash-chained; `efk verify-log`).

## Keeping the desktop app and the daemons' efk current

Install the hook once from the main checkout: `sh scripts/hooks/install.sh`, then pin it as a human:
`efk git pin` previews the sha256 of `<git-common-dir>/hooks/post-merge` and of the security-relevant
git config (every local, worktree and global record except local `branch.*`) with a token, and
`efk git pin --confirm <token>` records them. The daemon runs the hook only when its sha256 equals the
pinned one, and it never reads `core.hooksPath`; an unpinned or edited hook is logged as
`checkout_hook` with `reason: "HOOK_CHANGED"` and skipped (the fast-forward stands). The pinned
wrapper execs the tracked `scripts/hooks/post-merge.sh`, so pulling a change to that script needs no re-pin;
re-running `scripts/hooks/install.sh` (it rewrites the wrapper) or editing a hook or the git config by
hand (including `gh auth setup-git`) does, and until you re-pin, `fetch`, `ls-remote`, `push`, `pull`,
`clone`, `remote` and the `gh.pr_create` push fail with `GIT_CONFIG_CHANGED`.

**One-time migration after upgrading.** A factory created before `efk git pin` has no pin: nothing is
blocked, `efk diagnostics` warns (`git_pin`), and the post-merge hook does not run after a checkout
sync. Run `efk git pin`, check what it printed, then `efk git pin --confirm <token>`.

What updates main in the checkout: the factory daemon fast-forwards it after each EFK merge
(`sdlc.sync_checkout`, on by default) and then runs this hook (`checkout_synced` and `checkout_hook` in
`.factory/daemon.log`). Merges outside EFK, and terminal releases a daemon did not observe, wait for the next
EFK merge or for `git pull --ff-only`. A checkout on another branch, with local changes or with local
commits is left alone (`checkout_sync_skipped`).

On macOS the hook installs EFK.app; see [CONTRIBUTING.md](../CONTRIBUTING.md#local-git-hooks).

What one update of main does on Linux:

1. The CLI is rebuilt and installed to `~/.local/bin/efk`.
2. A background job builds the `.deb` (`bun run tauri:build --bundles deb`) in a detached worktree.
3. The app is extracted without sudo into `~/.local/lib/efk-desktop` (`$EFK_DESKTOP_INSTALL_DIR/efk-desktop`
   when set), with a menu entry `~/.local/share/applications/EFK.desktop` and the link `~/.local/bin/efk-desktop`.
4. The installed app's efk runs `install-self --to ~/.efk/bin --skills none --restart-daemons`.
   Idle daemons restart on that efk; busy ones keep running and switch at their next restart.

Prerequisites: `go`, `bun`, `cargo`, `dpkg-deb` and the WebKitGTK packages named in
[desktop/README.md](../desktop/README.md). Without one of the four tools the hook logs
`desktop: skipped (<tool> not found)`. `$HOME` and the install dir must be absolute paths made of
`A-Za-z0-9_@%+=:,./-`; anything else is skipped.

Log: `<git-common-dir>/efk-hook-desktop.log`. Rebuild by hand from the repo root:

```sh
sh scripts/hooks/post-merge.sh --desktop-worker "$(git rev-parse HEAD)"
```

On Linux the background build runs in its own systemd user scope and session, so restarting a daemon or
killing the process that ran the hook does not stop it. Without `systemd-run` or `setsid`, the desktop log
says `desktop: no systemd user scope or setsid` and the build shares its caller's cgroup and process group.

A failed run ends with `desktop: FAILED <sha> (<step>)` in the log, `<step>` being `build`, `bundle`,
`install` or `sync`; a good run ends with `desktop: done <sha>`. Nothing retries: the next update of
main or the manual rebuild tries again. A failed build or install leaves the previous app in place.

If the apt package is installed, remove it once: `sudo apt remove efk`. The hook never runs sudo and
logs this command when it finds the package. The reason: launching an app copies its own efk into
`~/.efk/bin` whenever the two differ, so an app older than `~/.efk/bin/efk` (the apt package) puts its
older efk back.

Check the result with `efk diagnostics` (row `daemon_efk`) and `efk daemon status` (field `efk_bin`),
and run the fix command they print when they report a difference.

The hook never replaces a file it did not write: a menu entry without the line
`X-EFK-Managed=post-merge-hook`, or a `~/.local/bin/efk-desktop` that is not the hook's link, is kept
and logged as `desktop: kept <path> (not written by this hook)`.

## Migrating a v2 (TypeScript) factory

`efk import-v2 --from <old .factory> --to <new dir>` replays a v2 log into the Go format. Keep the
old directory as `.factory-v2-archive/` (git-ignored).
