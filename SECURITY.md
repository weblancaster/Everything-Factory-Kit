# Security policy

Please report vulnerabilities privately through GitHub private vulnerability reporting.

EFK's CLI holds no keys. Its own network calls are read-only HTTPS fetches of public pages (`efk discover`, `efk kit add skill:`, and `efk pack list|show|install`, which read the public pack registry `weblancaster/efk-packs`), an HTTPS POST of the pack to https://everythingfactory.io/api/packs for `efk pack publish` (sent only when you run it; that relay opens the pull request on the registry with its own GitHub App, so no GitHub login or token of yours is involved), and `efk serve` (off unless you start it), which listens for the desktop app on other computers; a paired device can run any command as you on the host, see [docs/remote.md](docs/remote.md). By default `efk serve` refuses clients outside loopback, LAN, link-local, IPv6 ULA and CGNAT/Tailscale addresses (`REMOTE_PEER_REFUSED`; `--allow-public` opts out). `100.64.0.0/10` is generic CGNAT, not only Tailscale, and local tunnels or reverse proxies (`cloudflared`, `ngrok`, `tailscale funnel`, `ssh -R`) make peers appear as `127.0.0.1` and bypass the allowlist. Otherwise it runs the commands you configure (workers, checks, release), which may.

Known approval-gate limit: [docs/reference.md](docs/reference.md#known-limit-the-approval-gate-is-not-adversary-proof).

## GitHub credentials (Go kernel)

EFK takes **no GitHub tokens** (no `GH_TOKEN`, `GH_MERGE_TOKEN`, `GH_PR_TOKEN`). Branch push, PR
creation and merge are EFK effects (`gh.pr_create`, `git.merge_pr`) that run `git`/`gh` from the
EFK process with the user's ambient login (`gh auth login`, git credential helper). Each effect
preflights `gh auth status` and fails with `GH_AUTH_MISSING` (remediation: `gh auth login`).

Workers never receive `GH_*`/`GITHUB_TOKEN` and run with `GH_CONFIG_DIR` pointed at an empty
per-run directory, so `gh` inside a worker is logged out. A role's `env_allow` cannot name them:
`efk apply`, `efk config check` and `efk config set` refuse `GH_*`, `GITHUB_TOKEN`,
`GITHUB_ENTERPRISE_TOKEN`, `EFK_*`, and loader, shell-startup and git-command variables
(`LD_*`, `NODE_OPTIONS`, `BASH_ENV`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*` and the rest of the
[table](docs/reference.md#worker-environment)) with `ENV_ALLOW_RESERVED`, and every spawn drops
them, including from a factory an older efk applied. The table is defence in depth against an
accidental or hostile allowlist entry, not complete isolation: a worker still runs as you.

**Trade-off:** the effects act with the user's full GitHub identity rather than a narrowly scoped
token, so EFK's approval gates (policy tiers, `pr-gates`, `--match-head-commit`) are the only
guard on what is pushed/merged. Workers and gates run as your OS user, so without masking they can
read what you can: SSH private keys in `~/.ssh` (a key without a passphrase pushes to GitHub as
you), the `gh` hosts file `~/.config/gh/hosts.yml` (an OAuth token), stored Git credentials, and the
agent sockets (`SSH_AUTH_SOCK`; the keyring, gcr and gnupg sockets under `/run/user/<uid>`).
`efk diagnostics` (row `sandbox`) lists which of these exist on your machine.

### Credential masking (`sandbox.mask_credentials`, Linux)

With `sandbox.mask_credentials: true` applied (`efk apply`), EFK starts every worker (`efk next`),
gate (`efk verify`, including `gates.fingerprint`) and `efk improve` shadow run under bubblewrap
with these locations masked: `~/.ssh`, `~/.config/gh`, `$GH_CONFIG_DIR` and `$XDG_CONFIG_HOME/gh`
(when set in EFK's environment), `~/.cache/git/credential`, `~/.git-credential-cache` and
`/run/user/<uid>` are empty; `~/.git-credentials`, `~/.config/git/credentials` and `~/.netrc` read as
empty; `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
`GITHUB_ENTERPRISE_TOKEN`, `GIT_ASKPASS` and `SSH_ASKPASS` are unset. When bubblewrap cannot run,
EFK claims nothing and runs no gate (`SANDBOX_UNAVAILABLE`). Setup and side effects:
[docs/linux.md](docs/linux.md#credential-masking). The key is off by default because masked gates
cannot fetch private dependencies over SSH.

**It masks; it is not a sandbox.** The promise is exactly the locations above. Not covered:

- keys and tokens stored anywhere else: `ssh -i <path outside ~/.ssh>`, env files in your home,
  cloud CLI credentials (`~/.aws`, `~/.config/gcloud`, …), harness logins;
- credential helpers with custom stores (`store --file`, Git Credential Manager, `pass`);
  `efk diagnostics` warns about a global one;
- network access;
- Git hooks and config a worker writes into the repository's `.git` (shared by every worktree),
  unmasked or at a path that does not exist (see "Control plane read-only" below):
  EFK's own git commands neutralize hooks and fsmonitor, and once a human has run `efk git pin` they
  refuse (`GIT_CONFIG_CHANGED`) to run `fetch`, `ls-remote`, `push`, `pull`, `clone` or `remote`, or the
  `gh.pr_create` push, while the local, worktree or global git config differs from the pinned one, and
  the daemon runs the post-merge hook only when it is the pinned one (`HOOK_CHANGED`; `core.hooksPath`
  is ignored). The pin is defence in depth, not a boundary: a factory that was never pinned
  (`efk diagnostics` warns) is not checked, and other git commands (diff and filter drivers) still
  read the config unmasked;
- anything that runs worker-written code outside EFK. This repository's CI fallback
  (`.github/workflows/ci.yml`) runs `make lint test build docs-check` and `make e2e` from the PR
  checkout on the self-hosted runner labelled `efk-ms-a2` (user unit `efk-actions-runner.service`,
  running as the owner's OS user) whenever hosted CI does not start; `sandbox.mask_credentials`
  does not cover it ([docs/ci.md](docs/ci.md#security)). Choose one remedy: run the runner as a
  separate OS user without access to your SSH keys or `gh` login, or remove the `pull_request`
  fallback.

**Control plane read-only.** Under the mask, EFK's control plane is bound read-only
(`--ro-bind <path> <path>`, after `--bind / /`) wherever it exists: `<git-common-dir>/hooks`,
`<git-common-dir>/config` and `<git-common-dir>/config.worktree`, `~/.gitconfig`,
`~/.config/git/config` and `$XDG_CONFIG_HOME/git/config`, `~/.efk` and the serve directory
(`EFK_SERVE_DIR`: `clients.json`, certificates, `~/.efk/bin/efk`), `~/.local/bin/efk` (the
`efk install-self` default) and the symlink-resolved running binary, the directory of the factory
registry (`EFK_FACTORIES`, `EFK_USER_CONFIG`; default `~/.config/efk`), and `~/.config/systemd/user`
and `$XDG_CONFIG_HOME/systemd/user`. A worker cannot rewrite a hook, a git config, EFK's executable
or a systemd unit through these paths. `objects/`, `refs/`, `worktrees/<task>/` and `logs/` of the
git directory stay writable, so commits succeed. Folder factories have no git directory and bind
no git hooks or config.

**A path that does not exist is skipped.** bwrap cannot protect a path that is absent from a
`--bind / /` root, and EFK must not create files in your home. A worker that creates a missing
`~/.gitconfig`, `~/.config/git/config` or `config.worktree` is therefore not stopped by the mount;
the config pin catches it instead: its digest covers the `global` scope, and kernel network git
refuses (`GIT_CONFIG_CHANGED`) while the config differs from the pinned one. This is a detection
after a pin, not a read-only boundary, and a factory that was never pinned is not checked. The same
holds for `~/.local/bin/efk` or a registry directory that does not exist yet.

**`.factory/` read-only, worker RPC.** Under the mask the factory directory (`.factory/`:
`events.jsonl`, `efk.yaml`, `locks`, `blobs`) is bound read-only (`--ro-bind <factory> <factory>`),
and only the run's own `<run_dir>` and `<artifacts_dir>` are bound read-write on top of it (two
`--bind` arguments after the read-only one). A masked worker cannot rewrite the event log or the
config, and `efk submit` and `efk approve effect:<id> --justify` cannot write the board from inside
it. `efk next` therefore serves them: it listens on a Unix domain socket `/tmp/efk-<n>/k.sock` (the
directory mode `0700`, the socket `0600`, removed when `efk next` exits; never TCP), exports its path
as `EFK_KERNEL_SOCK`, and the worker's `efk submit` and `efk approve --justify` send the request over
it with `Authorization: Bearer <EFK_WORKER_TOKEN>`. The kernel compares the token's sha256 with the
run's in constant time (401 otherwise), serves exactly `POST /v1/submit` and `POST /v1/approve`, and
records the event itself, as the agent of that run. The self-approval rules are unchanged: only the
applied config decides which kinds an agent may approve. A socket path longer than 100 bytes
refuses the run before it claims anything (`SOCK_PATH_TOO_LONG`). `/tmp` stays reachable inside the
mask; the socket is not a credential and any process of the worker holding the token can use it, as
it could before. Without `sandbox.mask_credentials` nothing is read-only: the same worker, running
as you, can still write `.factory/` directly, and the socket is only the route `efk submit` takes.

Run untrusted harnesses under a separate OS user or a container if you need more than this.

#### macOS (Seatbelt)

On macOS the same key runs every worker, gate and `efk improve` shadow run under
`/usr/bin/sandbox-exec -p <profile> -- /usr/bin/env -u <VAR>... --` (Seatbelt). The profile is
`(version 1) (allow default)` plus deny rules, so it masks; it is not a sandbox. When
`/usr/bin/sandbox-exec` cannot run `/usr/bin/true` under the profile, EFK claims nothing and runs no
gate (`SANDBOX_UNAVAILABLE`).

- Read and write denied: `~/.ssh`, `~/.config/gh`, `$GH_CONFIG_DIR`, `$XDG_CONFIG_HOME/gh`,
  `~/.cache/git/credential` and `~/.git-credential-cache` (the directory and everything under it);
  `~/.git-credentials`, `~/.config/git/credentials`, `~/.netrc` and the `SSH_AUTH_SOCK` path.
- `SSH_AUTH_SOCK` additionally gets a `network-outbound` deny for that Unix socket, because a file
  deny does not stop `connect(2)`. The masked variables listed above are unset with `env -u`.
- Write denied (control plane): `<git-common-dir>/hooks`, `<git-common-dir>/config`,
  `<git-common-dir>/config.worktree`, `~/.gitconfig`, `~/.config/git/config`,
  `$XDG_CONFIG_HOME/git/config`, `~/.efk`, the serve directory, the factory registry directory,
  `~/.local/bin/efk`, the symlink-resolved running binary and `~/Library/LaunchAgents`.
- `.factory/` write denied, then the run's `<run_dir>` and `<artifacts_dir>` write allowed, in that
  order (Seatbelt applies the last matching rule): `(deny file-write* (subpath "<factory>"))`
  followed by `(allow file-write* (subpath "<run_dir>") (subpath "<artifacts_dir>"))`.
  `EFK_KERNEL_SOCK` works as on Linux; a Unix socket under `/tmp` needs no rule.
- Rules are path based. Each path is canonicalized (symlinks resolved on its deepest existing
  ancestor, so `/var/...` is `/private/var/...`) and is emitted whether or not it exists, so a
  worker also cannot create a missing `~/.gitconfig`.

**Not masked on macOS:** the login Keychain and securityd. A token that `gh` keeps in the Keychain
(its keyring storage) and harness logins such as Claude Code's stay reachable by design, so a
worker that can run `gh auth token` can still read it. Everything else listed under "Not covered"
above applies as well. `efk diagnostics` says so on the `sandbox` row. `sandbox-exec` is deprecated
by Apple; it still ships and works, but Apple may remove it. There is no `/run/user/<uid>` on
macOS, and no PID namespace: other processes stay visible.

### Recommended `main` ruleset

Make the base branch refuse direct pushes, so a leaked credential cannot land code without a pull
request: a branch ruleset on the default branch with a `pull_request` rule (0 approvals is enough
for EFK's own merges), `non_fast_forward` and `deletion`, enforcement `active` and no bypass
actors. EFK's merges go through the PR path (`gh pr merge --match-head-commit`), so they keep
working. `efk diagnostics` (row `base_branch`) is ok only when such a ruleset applies and reports
`current_user_can_bypass: "never"` for your account, or classic branch protection requires pull
request reviews and includes administrators.

```sh
gh api -X POST repos/<owner>/<repo>/rulesets --input - <<'EOF'
{"name": "main: changes via pull request", "target": "branch", "enforcement": "active",
 "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
 "bypass_actors": [],
 "rules": [{"type": "deletion"}, {"type": "non_fast_forward"},
           {"type": "pull_request", "parameters": {"required_approving_review_count": 0,
             "dismiss_stale_reviews_on_push": false, "require_code_owner_review": false,
             "require_last_push_approval": false, "required_review_thread_resolution": false}}]}
EOF
```
