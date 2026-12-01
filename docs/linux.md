# Linux

Running EFK on a Linux host: the CLI on PATH, the daemon as a systemd user service, the
environment its gates and workers get, and the desktop app package. Verbs and error codes:
[reference.md](reference.md). Building the desktop bundles: [desktop/README.md](../desktop/README.md).

## CLI

```sh
make build && ./dist/efk install-self   # copies dist/efk to ~/.local/bin/efk
command -v efk                          # expect ~/.local/bin/efk
```

Put `~/.local/bin` on PATH in your login profile. Ubuntu's default `~/.profile` adds it at login
when the directory exists, so log out and back in after the first install.

## Daemon

```sh
efk daemon install                 # write, enable and start the systemd user unit
efk daemon status                  # installed, running, last_tick_at, in_flight, file, efk_bin
systemctl --user status 'dev.efk.daemon.*'
tail -f .factory/daemon.log        # the unit appends stdout and stderr here
loginctl enable-linger "$USER"     # start at boot, keep running after logout
loginctl show-user "$USER" -p Linger
```

The unit is `~/.config/systemd/user/dev.efk.daemon.<folder-slug>-<id-hash>.service`
(`internal/cli/daemon_service.go`), with `Restart=on-failure` and `WantedBy=default.target`.

- `efk daemon install` writes the PATH of the shell that runs it into the unit
  (`Environment=PATH=`). The systemd user manager does not read shell profiles, so this copy is
  the PATH every gate and worker of the factory gets. Run it from a login shell in which `git`,
  `gh`, the gate toolchain and every role's harness CLI resolve.
- Re-run `efk daemon install` after installing or moving a toolchain. With a version manager,
  put its shims directory on PATH, not one version's `bin`.
- Check the unit's PATH; list your gate toolchain and each role's harness CLI in the loop:

  ```sh
  unit=$(efk daemon status | sed -n 's/.*"file":"\([^"]*\)".*/\1/p')
  p=$(sed -n 's/^Environment=PATH=//p' "$unit")
  for b in git gh make go hermes; do
    env -i PATH="$p" sh -c "command -v $b" >/dev/null || echo "missing: $b"
  done
  ```

- `efk diagnostics` reads that PATH back (`servicePath` in `internal/cli/daemon_restart.go`; it never
  re-parses the unit itself): row `harnesses` resolves each role's harness CLI on it and row
  `gate_tools` resolves the executable of every applied gate command (`make`, `go`, `bun`, a script
  under the repo root). A missing tool is a warn; fix it with the loop above, then re-run
  `efk daemon install` from a login shell where the tool resolves. A gate command the row cannot
  read (command substitution, subshell, compound command, a path after `cd`) is a warn too:
  call a script under the repo from the gate. Without an installed unit the rows use the PATH of
  the shell that runs `efk diagnostics`.
- `efk diagnostics --probe-auth` (opt-in) runs each role harness's auth-status command in the
  role's worker environment, under the credential mask when it is on, with a 10 s limit and its
  output discarded (`diagAuthProbes` in `internal/cli/diagprobe.go`). It may refresh local auth
  files. No built-in harness has a verified auth-status subcommand yet, so every probe reports
  `skip`.

- Cap the daemon's unit in `.factory/efk.yaml` (operational keys, read from the file without an
  apply; `internal/cli/daemon_service.go`):

  ```yaml
  limits:
    daemon_memory_max: 4G   # MemoryMax=<bytes>; bytes or a K/M/G/T suffix (1024-based), at least 256M
    daemon_tasks_max: 512   # TasksMax=<n>; integer, at least 32
  ```

  Omit a key to leave that limit unset: the unit has no `MemoryMax=` / `TasksMax=` line. Both
  `efk daemon install` and `efk install-self --restart-daemons` render them, so a restart keeps
  the caps and picks up an edited value. A value below the minimum is `CONFIG_INVALID`, and
  install and restart refuse to write a unit from an invalid config. The macOS launchd plist
  has no equivalent and ignores them. The caps apply to the whole unit cgroup, daemon and
  everything it spawns. Once per-worker and per-gate scopes are enabled, `daemon_memory_max`
  caps the daemon process and the scopes cap workers and gates.
- <a id="per-run-memory-scopes"></a>Cap each worker and each gate command with its own cgroup v2 scope
  (operational keys, same size syntax and 256M minimum as `daemon_memory_max`; `internal/worker/cgroup.go`):

  ```yaml
  limits:
    worker_memory_max: 6G   # MemoryMax= of each worker run's scope
    gate_memory_max: 4G     # MemoryMax= of each gate command's scope
  ```

  With a key set, `worker.Run` starts the process as
  `systemd-run --user --scope --quiet --slice=efk-<label>.slice --unit=<unit> -p MemoryMax=<bytes> -- [bwrap … --] <command>`.
  `systemd-run` is outside the credential mask's `bwrap` (which hides `/run/user/<uid>/bus`), and it
  stays a scope, not a service, so the run keeps its process group, `SameLeader` and `killGroup`.
  `XDG_RUNTIME_DIR` (and `DBUS_SESSION_BUS_ADDRESS` when set) reach the process even when the role's
  `env_allow` omits them: `systemd-run` needs them to find the user manager, and the command inherits them.
  - Unit names: a worker is `efk-<run id>-worker-<nonce>`; gate command *n* (its index among the
    sorted command names) is `efk-<run id>-<label>-<n>-<nonce>`, `<label>` being `base` (the
    `--base-dir` baseline), `task`, `folder` (a folder factory's run) or `shadow-A`/`shadow-B`
    (`efk improve run`, run id `shadow-<rand>`), and `<nonce>` 4 random bytes in hex. The baseline and
    the task run of one verify share the run id, and a verify can run again, so the label and the
    nonce keep every unit name unique.
  - Slice: every scope joins `efk-<label>.slice`, `<label>` being the daemon service's label
    (`dev.efk.daemon.<folder>-<hash>`); systemd nests a slice at each `-`. `efk daemon uninstall` and
    teardown (`stopService`) also run `systemctl --user stop efk-<label>.slice`, so scoped workers
    and gates stop with the daemon, and the daemon's resource sample adds the slice's `cpu.stat`,
    `memory.stat` and every scope's `cgroup.procs` to the service cgroup's. A run started by hand
    (`efk next`, `efk verify`) joins the same slice.
  - Confinement is checked, not assumed: after the start the run's `/proc/<pid>/cgroup` is polled
    (2 s at most) until it ends in `<unit>.scope`, then the scope's `memory.max` must be at most the
    requested bytes and less than 64 KiB below them (page rounding). A run that does not get there is
    killed and fails with `CGROUP_UNAVAILABLE`; it never runs uncapped. `efk next` blocks the claimed
    task with it, `efk verify` blocks the submitted task. `efk diagnostics` row `cgroup` probes this.
  - OOM attribution: on any non-zero exit EFK reads `systemctl --user show <unit>.scope -p Result --value`
    (retrying for about 250 ms while systemd notices the emptied cgroup); `oom-kill` sets the run's
    `OOM`. The scope is started without `--collect`, so the failed scope stays readable until EFK
    runs `systemctl --user reset-failed <unit>.scope` afterwards. A worker with `OOM` blocks its task
    with `WORKER_OOM`, a gate command with `GATE_OOM` (no verdict, no attempt spent); a human raises
    the limit, then `efk unblock`.
  - Requirements: a running systemd user manager, `XDG_RUNTIME_DIR`, and the `memory` controller
    delegated to it (`cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers`).
    `MemoryMax=` bounds RAM only: a host with swap lets a scope use swap beyond it before the kernel
    kills anything, so also set `MemorySwapMax=0` on the user manager (or disable swap) when the cap
    must be hard.
  - macOS has no cgroups: the same keys are a soft cap. Every 5 s EFK sums the resident set of the
    run's process tree (`internal/procstat`, as the daemon's own sample does) and, above the limit,
    kills the process group and sets `OOM`. RSS counts shared pages once per process, so the figure is
    an upper bound, a run can exceed the limit for up to one interval, and a process that left the
    tree with `setsid` is not counted. On Linux the soft cap is never used: the kernel enforces the limit.
- One daemon per factory: while the service runs, `efk daemon --once` fails with
  `DAEMON_RUNNING`. Watch with `efk board` and `efk pending`, or run `efk daemon uninstall` first.
- The service name comes from the folder name and its real path. Run `efk daemon uninstall`
  before moving or renaming the repo and `efk daemon install` after.
- When the daemon's efk is another build than the efk you run, `efk diagnostics` warns in row
  `daemon_efk` and `efk daemon status` shows `efk_bin.differs`. The fix they print is the sync
  command (`efk install-self --to ~/.efk/bin --restart-daemons`), which installs this efk for the
  daemons and restarts each idle one, a stopped one included; a busy one is deferred, so run it
  again later.
- The daemon samples its own resource use every 5 s into `.factory/locks/daemon.resources.json`
  (`internal/procstat`, shown by `efk overview` as `daemon.resources` and in the desktop app's
  sidebar). When `/proc/self/cgroup` ends in the factory's own unit (`<label>.service`), CPU is the
  cgroup's `cpu.stat` `usage_usec`, memory its `memory.stat` `anon` and the process count its
  `cgroup.procs`, so processes that left the tree with `setsid` still count; the factory slice
  (`efk-<label>.slice`, where per-run scopes live) is added to each of the three when it exists. Otherwise (a daemon
  started by hand, or another cgroup layout) it walks `/proc/<pid>/task/*/children` from its own
  pid: memory is the summed resident pages (`/proc/<pid>/statm`) of the tree (an upper bound), and
  CPU over each window is the sum of per-process growth, each process keyed by pid and start time
  (so a reused pid is a new process): a process seen in both samples adds the growth of its
  `/proc/<pid>/stat` times (its own plus its reaped children's), one born in the window adds all of
  its time, the daemon adds its `getrusage` self and children growth. Time already counted for a
  process that disappeared since is taken back out of its nearest live ancestor's figure (the
  daemon's, or a live process's in the tree), where reaping re-reports it, so it is counted once
  even when a whole chain (a worker's shell, its harness, their tools) exits in one window.
  Residual limitation: when a process dies without a live process in the tree reaping it (for
  example a worker's process group killed on timeout or cancel), the CPU it used between the last
  sample and its death is not counted, and the time taken back out of the ancestor's figure was
  never re-reported, so that figure reads low for the window (never below 0): at most one 5 s
  window. macOS
  works the same way with `ps -S` and `lstart`.
- After each EFK merge, the daemon fast-forwards the checkout it runs in and runs the post-merge hook
  (see [dogfood.md](dogfood.md)) only when its sha256 is the one a human pinned with `efk git pin`
  (`checkout_hook` with `reason: "HOOK_CHANGED"` otherwise); a checkout on another branch, with local changes or with local
  commits, is left alone, and `checkout_sync_skipped` in `.factory/daemon.log` says why.
- A role whose applied `env_allow` still lists a [reserved name](reference.md#worker-environment)
  (a factory an older efk applied) does not stop the daemon, and its workers never get the name.
  The daemon runs `efk next` in process and discards that verb's stderr, so it writes
  `ENV_ALLOW_RESERVED: roles.<id>.env_allow: <NAME> not passed to the worker (<reason>); make sure efk.yaml no longer lists it, then run efk apply`
  itself, on its own stderr, which the unit appends to `.factory/daemon.log`
  (`grep ENV_ALLOW_RESERVED .factory/daemon.log`). It says it once per role and name each time the
  daemon starts, on the first tick whose applied config lists it, and never again while that
  daemon runs: not on later ticks, not on worker runs.
  Remove the name from `efk.yaml` and run `efk apply`: a daemon that starts after that finds no
  reserved name in the applied config and says nothing.

## Running efk from an agent's shell

What reaches the processes EFK starts:

| Process | Environment |
| :-- | :-- |
| Worker (harness run) | `roles.<id>.env_allow` (`efk init` writes `[PATH, HOME]`; [reserved names](reference.md#worker-environment) are refused and never passed), EFK's own variables and an empty `GH_CONFIG_DIR` (`internal/worker/env.go`); under bubblewrap with [credential masking](#credential-masking) on |
| Gate command | `PATH`, `HOME`, `TMPDIR` and `LANG` of the process running `efk` (`gateEnv` in `internal/cli/work.go`), plus the task's identity: `EFK_TASK_ID`, `EFK_WORKSPACE` (absolute directory the gates run in) and `EFK_ROOT` (absolute repo root, or a folder factory's folder) (`gateIdentity`). The identity is part of the gate cache key, so a cached pass only answers the same task in the same directory; `gates.fingerprint` gets `gateEnv` only. The `--base-dir` baseline run gets the same `EFK_TASK_ID` and its own `EFK_WORKSPACE`, so a gate that writes per-task files must key them by `EFK_WORKSPACE` too. Under bubblewrap with [credential masking](#credential-masking) on, which passes all of these through unchanged |
| Routine precheck | `PATH`, `HOME`, `TMPDIR` and `LANG` of the daemon (`gateEnv`) plus `EFK_ROUTINE_ID` (`runPrecheck` in `internal/cli/routineprecheck.go`); working directory a throwaway detached worktree. Under bubblewrap with [credential masking](#credential-masking) on, which hides the `gh` login and the other masked credential paths from the precheck; if masking is required and cannot run, the precheck does not run and the slot is skipped with `PRECHECK_FAILED` |
| Daemon service | The PATH of the shell that ran `efk daemon install` |

In a folder factory (`mode: folder`) workers and gates get the same environment; their working
directory is the task's run folder under `outputs/` ([Folder factories](reference.md#folder-factories)).

An agent's tool shell often carries its own PATH entries, a private `TMPDIR` and harness
variables (`efk diagnostics` warns when any `HERMES_*` is set). From an agent, run efk with a
clean environment and an explicit PATH:

```sh
env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" \
  PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" efk diagnostics
```

Add your toolchain directories to that PATH. `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`
let `systemctl --user` reach your user manager for `efk daemon install` and `uninstall`.

## Credential masking

`sandbox.mask_credentials: true` (a safety key, off by default) runs every worker (`efk next`),
gate (`efk verify`, including the `gates.fingerprint` command), `efk improve` shadow run and
`worktree.setup` command under
bubblewrap with the standard Git/GitHub credential locations masked. It masks; it is not a
sandbox: what it does not cover is listed in [SECURITY.md](../SECURITY.md#credential-masking-sandboxmask_credentials-linux)
and below.

Install bubblewrap and check that it runs as your user:

```sh
sudo apt install bubblewrap                                   # Ubuntu/Debian
command -v bwrap                                              # /usr/bin/bwrap
bwrap --bind / / --dev /dev --proc /proc -- true && echo ok   # EFK probes its full mask the same way
```

Ubuntu restricts unprivileged user namespaces with AppArmor
(`sysctl kernel.apparmor_restrict_unprivileged_userns` prints 1). The distro's bubblewrap still
works on Ubuntu 24.04+: the `apparmor` package ships the profile
`/etc/apparmor.d/bwrap-userns-restrict` for `/usr/bin/bwrap`. A `bwrap` copied or built elsewhere
lacks it and fails the check. This page covers the Linux (bubblewrap) mask; macOS uses Seatbelt (SECURITY.md); on any other OS the key fails closed.

Turn it on, then have a human apply it:

```yaml
sandbox:
  mask_credentials: true
```

```sh
efk pending                         # the config item and its token
efk apply --confirm <token>         # typed by the human
efk diagnostics                     # row sandbox: ok "masking <n> locations" (credential locations; the read-only control-plane binds are not counted)
```

For each claim, verify and improve run EFK resolves `bwrap` on its PATH, builds the arguments from
its own `HOME`, uid, `GH_CONFIG_DIR`, `XDG_CONFIG_HOME` and a `worker.MaskOpts` (`GitCommonDir` from `git rev-parse --git-common-dir` for code factories) (`internal/worker/mask.go`), and runs
the result once with `true`. Anything that fails stops the run before it changes state:
`efk next` claims nothing, `efk verify` runs no gate, `efk improve run` creates no shadow worktree,
all with `SANDBOX_UNAVAILABLE`. The processes then run as
`bwrap --die-with-parent --unshare-pid --bind / / --dev /dev --proc /proc … -- <command>`. Each run gets
its own PID namespace and `/proc`, so it sees only its own processes and cannot reach another
process's `/proc/<pid>/root` (an unmasked view of the files) or `/proc/<pid>/environ`:

| Masked | How |
| :-- | :-- |
| `~/.ssh`, `~/.config/gh`, `$GH_CONFIG_DIR`, `$XDG_CONFIG_HOME/gh` (when set for EFK), `~/.cache/git/credential`, `~/.git-credential-cache`, `/run/user/<uid>` | an empty tmpfs over each existing directory |
| `~/.git-credentials`, `~/.config/git/credentials`, `~/.netrc` | `/dev/null` bound read-only over each existing file |
| `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GIT_ASKPASS`, `SSH_ASKPASS` | unset |

| `<git-common-dir>/hooks`, `<git-common-dir>/config` and `config.worktree`, `~/.gitconfig`, `~/.config/git/config`, `$XDG_CONFIG_HOME/git/config`, `~/.efk`, the serve directory (`EFK_SERVE_DIR`), `~/.local/bin/efk`, the symlink-resolved running binary (`os.Executable()`), the registry directory (`filepath.Dir(registry.Path())`, honoring `EFK_FACTORIES` / `EFK_USER_CONFIG`; default `~/.config/efk`), `~/.config/systemd/user`, `$XDG_CONFIG_HOME/systemd/user` | `--ro-bind <path> <path>` over each existing path, after `--bind / /` (EFK's control plane; `objects/`, `refs/`, `worktrees/<task>/` and `logs/` stay writable so commits succeed) |

| the factory directory (`.factory/`) | `--ro-bind <factory> <factory>`, then `--bind <run_dir> <run_dir>` and `--bind <artifacts_dir> <artifacts_dir>` on top (`MaskOpts{FactoryDir, RunDir, ArtifactsDir}`): a worker can write only its own run and artifacts directories |

A worker cannot write the board, so `efk next` serves `efk submit` and `efk approve effect:<id>
--justify` over a Unix socket: `os.MkdirTemp("/tmp", "efk-")` (mode `0700`), `<dir>/k.sock` (mode
`0600`), exported as `EFK_KERNEL_SOCK` (the path is about 25 bytes, so a long `run_dir` cannot
break it; never under `/run/user/<uid>`, which the mask empties). `/tmp` is bound, so the socket
stays reachable. The directory is removed when `efk next` exits. A path over 100 bytes fails before
the claim with `SOCK_PATH_TOO_LONG`. The kernel checks `Authorization: Bearer <EFK_WORKER_TOKEN>`
(401 otherwise) and serves only `POST /v1/submit` and `POST /v1/approve`
(`internal/worker/rpc.go`). The two verbs use the socket whenever `EFK_KERNEL_SOCK` is set in a
worker, masked or not; without it they run locally as before.

Missing paths are skipped, never created: bwrap cannot protect a path that does not exist inside a
`--bind / /` root, so a worker that creates a missing global git config or `config.worktree` is
caught by the git config pin (`GIT_CONFIG_CHANGED`), not blocked
([SECURITY.md](../SECURITY.md#credential-masking-sandboxmask_credentials-linux)). A folder
factory has no `<git-common-dir>`, so it binds no git hooks or config. Everything else of the host stays as it is: the rest of
your home (harness logins included), `/tmp`, the repository and the network.

Side effects inside workers and gates:

- ssh is unusable: no keys and no agent, and root-owned files such as `/etc/ssh/ssh_config` show
  as owned by `nobody`, so ssh refuses to start. Gates that fetch private dependencies over SSH
  fail; keep the key off for such repos.
- Every root-owned file shows as `nobody`; `sudo` does not work.
- `/run/user/<uid>` is empty: no session D-Bus, keyring, `systemctl --user` or desktop sockets.
- `/dev` is a minimal fresh one (no GPU or other devices).

Not covered, beyond the list in [SECURITY.md](../SECURITY.md#credential-masking-sandboxmask_credentials-linux):

- The paths come from EFK's own environment. ssh reads `~/.ssh` from the passwd entry, not from
  `HOME`: run EFK with `HOME` set to your real home directory (the systemd unit and a login shell
  do), or a worker's ssh reads the unmasked keys.
- The self-hosted CI runner. `.github/workflows/ci.yml` falls back to the runner labelled
  `efk-ms-a2` (user unit `efk-actions-runner.service`, running as your user) whenever hosted CI
  does not start, and runs `make lint test build docs-check` and `make e2e` from the PR checkout:
  worker-written code, as you, outside EFK. Masking does not reach it. Choose one remedy: run the
  runner as a separate OS user without access to your SSH keys or `gh` login, or remove the
  `pull_request` fallback ([ci.md](ci.md#security)).

Tests of the mask on this host (they skip, with the reason, where bubblewrap cannot run;
`EFK_REQUIRE_MASK_TESTS=1` makes them fail instead):

```sh
EFK_REQUIRE_MASK_TESTS=1 go test ./internal/worker ./internal/gate ./internal/cli -run 'Mask|Sandbox' -v
# read-only .factory/ and the kernel socket under bwrap (TestWorkerRPCBwrapLive must PASS, not skip)
EFK_REQUIRE_MASK_TESTS=1 go test -v -run 'TestWorkerRPC' ./internal/...
# run any command under the production mask (EFK_MASK_SMOKE_DIR sets its directory)
EFK_MASK_SMOKE_CMD='hermes -z "Reply with the single word OK"' go test ./internal/worker -run TestMaskSmoke -v
```

## Worktree hydration

`worktree.copy_ignored` copies gitignored paths (such as `node_modules` or a build cache) from the
primary checkout into each new PRODUCE worktree before the task is claimed; `worktree.setup` then
runs once in it (`sh -c`, own process group, 30 minutes, the same env as a gate, output redacted into
`.factory/worktree-setup/<task>.log`, under the credential mask when `sandbox.mask_credentials` is on).
Copies are private (no symlink into the primary checkout): on Linux each file is reflinked with
`FICLONE` where the filesystem supports it (btrfs, XFS with reflink) and plain-copied otherwise;
plain copies count against the 2 GiB budget, reflinks do not. A failure parks the task
`blocked_human` and removes the worktree with `git worktree remove` (never `--force`); one git
refuses to remove stays, with its path in the task's message.

## Desktop app

In a source checkout with the hook installed (`sh scripts/hooks/install.sh`), every update of main builds the .deb, installs the app without sudo into `~/.local/lib/efk-desktop` and syncs `~/.efk/bin/efk`, as [dogfood.md](dogfood.md#keeping-the-desktop-app-and-the-daemons-efk-current) describes; the package install below is the way without the hook.

Build the bundles per [desktop/README.md](../desktop/README.md), then install the Debian package:

```sh
sudo apt install ./desktop/src-tauri/target/release/bundle/deb/EFK_<version>_amd64.deb
```

- Package `efk` installs `/usr/bin/efk-desktop`, `/usr/bin/efk` (the bundled CLI),
  `/usr/share/applications/EFK.desktop` and icons, and depends on `libwebkit2gtk-4.1-0` and
  `libgtk-3-0`. `~/.local/bin/efk` still comes first on a login PATH.
- Local rebuilds keep the version in `desktop/src-tauri/tauri.conf.json`, so apt sees a rebuild
  as already installed: `sudo apt install --reinstall ./EFK_<version>_amd64.deb`. Remove with
  `sudo apt remove efk`.

When its bundled CLI differs from `~/.efk/bin/efk`, the app copies it there
(`install-self --to ~/.efk/bin`) and reinstalls each registered factory's daemon with
`--efk-bin ~/.efk/bin/efk`, unless that daemon has work in flight and a fresh tick
(`desktop/src-tauri/src/efksync.rs`). The reinstalled unit's PATH is `~/.efk/bin` followed by what
`$SHELL -lc 'printf %s "$PATH"'` prints from the app (`desktop/src-tauri/src/paths.rs`): your
login profile applied on top of the app's own PATH.

- Launched from the GNOME app grid, the app's own PATH is the session default (no `~/.local/bin`,
  no version-manager shims). Keep toolchain PATH lines where a login shell reads them
  (`~/.profile`, or `~/.bash_profile` if it exists; `~/.zprofile` for zsh); `~/.bashrc` lines
  below its interactive guard are skipped.
- Launched from a terminal, the app passes that terminal's PATH on to the daemons it reinstalls.
- After the app updates, rerun the PATH check above and `efk diagnostics`.
- Sync log: `~/.local/share/io.everythingfactory.efk/logs/efk-sync.log`. Factory registry:
  `~/.config/efk/factories.json` (`efk factories --json`).
- An app older than `~/.efk/bin/efk` puts its older efk back at launch, so with the hook remove an
  apt-installed copy once with `sudo apt remove efk`, then check `efk diagnostics` (row `daemon_efk`).

## GitHub Actions runner

This repo's CI falls back to a self-hosted runner installed as the systemd user service `efk-actions-runner.service`. Setup, labels and removal: [ci.md](ci.md).
