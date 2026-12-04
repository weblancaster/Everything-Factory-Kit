#!/usr/bin/env bash
# Local CI fallback: runs the CI gates on this machine and posts a GitHub commit
# status named "local-ci". Uses only `gh` auth and the Statuses API, so it works
# when GitHub Actions cannot run. Only commits on branches of this repository run
# here, never a fork's.
# See docs/local-ci.md.
#
#   scripts/local-ci.sh run <pr-number|sha>   run once for one PR or commit
#   scripts/local-ci.sh sweep                 run for every open same-repo PR + main whose
#                                             head has no "local-ci" status and whose
#                                             Actions CI is not passed or running
#   scripts/local-ci.sh heads                 print the commits sweep considers (fork PRs never)
#   scripts/local-ci.sh install|uninstall     run `sweep` every 10 min (launchd on macOS, systemd --user timer on Linux)
set -euo pipefail

CONTEXT="local-ci"
LABEL="dev.efk.local-ci"
ROOT="${LOCAL_CI_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
REPO="${LOCAL_CI_REPO:-$(cd "$ROOT" && gh repo view --json nameWithOwner -q .nameWithOwner)}"
STATE="${LOCAL_CI_HOME:-$HOME/.efk/local-ci}"
mkdir -p "$STATE/logs"

# Strip inherited agent/CI env so gates behave as on a clean shell.
for v in $(env | grep -o '^HERMES_[A-Z_]*' || true); do unset "$v"; done
unset EFK_RUN_ID GITHUB_ACTIONS CI || true

status() { # sha state description
  gh api -X POST "repos/$REPO/statuses/$1" -f state="$2" -f context="$CONTEXT" \
    -f description="$3" >/dev/null
}

actions_covers() { # sha -> 0 when Actions "ci" passed or is still queued/running on sha
  local s
  s=$(gh api "repos/$REPO/commits/$1/check-runs" -q '[.check_runs[] | select(.name=="ci") | "\(.status)/\(.conclusion)"] | first // ""')
  case "$s" in completed/success|queued/*|in_progress/*) return 0 ;; *) return 1 ;; esac
}

has_status() { # sha -> 0 when local-ci already reported on sha
  [ -n "$(gh api "repos/$REPO/commits/$1/statuses" -q "[.[] | select(.context==\"$CONTEXT\")] | first | .state // empty")" ]
}

# The repository is public: a fork's PR is a stranger's code, and the gates run it as this
# machine's user. Only commits on branches of $REPO run here. Never fetch a commit by id:
# GitHub serves any commit in the fork network that way. An unknown origin counts as a fork.
heads() { # commits sweep considers: open same-repo PR heads and main
  { gh pr list -R "$REPO" --state open --limit 200 --json headRefOid,isCrossRepository \
      -q '.[] | "\(.headRefOid) \(.isCrossRepository)"' | awk '$2 == "false" { print $1 }'
    gh api "repos/$REPO/branches/main" -q .commit.sha; } | sort -u
}

on_origin_branch() { # sha -> 0 when a branch of origin contains it (stale origin/pr/* refs excluded)
  git -C "$ROOT" for-each-ref --contains "$1" --format='%(refname)' refs/remotes/origin/ 2>/dev/null |
    grep -v '^refs/remotes/origin/pr/' | grep -q .
}

run_one() { # pr-number or sha
  local sha="" line fork
  git -C "$ROOT" fetch -q --prune origin 2>/dev/null || true # branches only, never a commit by id
  if [[ "$1" =~ ^[0-9]+$ ]]; then
    line=$(gh pr view "$1" -R "$REPO" --json headRefOid,isCrossRepository \
      -q '"\(.headRefOid) \(.isCrossRepository)"' || true)
    fork=${line##* }
    if [ -z "$line" ] || [ "$fork" != "false" ]; then
      echo "local-ci: PR #$1 is from a fork or its origin is unknown; refusing to run its code here" >&2
      return 2
    fi
    sha=${line%% *}
  else
    sha=$(git -C "$ROOT" rev-parse -q --verify "$1^{commit}" 2>/dev/null || true)
  fi
  if [ -z "$sha" ] || ! on_origin_branch "$sha"; then
    echo "local-ci: $1 is not on a branch of $REPO; refusing to run it here" >&2
    return 2
  fi
  local wt="$STATE/wt-${sha:0:12}" log="$STATE/logs/${sha:0:12}.log"
  git -C "$ROOT" worktree remove --force "$wt" 2>/dev/null || true
  # Explicit checks: sweep calls run_one under `||`, which disables set -e here.
  if ! git -C "$ROOT" worktree add -q --detach "$wt" "$sha"; then
    echo "local-ci ${sha:0:7}: cannot check out commit" >&2; return 1
  fi
  trap 'git -C "$ROOT" worktree remove --force "$wt" 2>/dev/null; status "$sha" error "interrupted" 2>/dev/null; exit 130' INT TERM
  status "$sha" pending "running on $(hostname -s)" || true
  local start=$SECONDS rc=0 failed=""
  : >"$log"
  for gate in lint test build docs-check e2e desktop-check; do
    echo "== make $gate" >>"$log"
    if ! (cd "$wt" && make "$gate") >>"$log" 2>&1; then rc=1; failed="$gate"; break; fi
  done
  git -C "$ROOT" worktree remove --force "$wt" || true
  trap - INT TERM
  local secs=$((SECONDS - start))
  if [ "$rc" = 0 ]; then
    status "$sha" success "all gates passed in ${secs}s on $(hostname -s)"
    echo "local-ci ${sha:0:7}: success (${secs}s) log=$log"
  else
    status "$sha" failure "make $failed failed on $(hostname -s) (log: ${log/#$HOME/~})"
    echo "local-ci ${sha:0:7}: failure at make $failed (${secs}s) log=$log"
  fi
  return "$rc"
}

sweep() {
  local lock="$STATE/sweep.lock"
  if ! mkdir "$lock" 2>/dev/null; then
    if kill -0 "$(cat "$lock/pid" 2>/dev/null)" 2>/dev/null; then echo "sweep already running"; return 0; fi
    rm -rf "$lock"; mkdir "$lock"
  fi
  echo $$ >"$lock/pid"
  trap "rm -rf '$lock'" EXIT
  local shas
  shas=$(heads)
  for sha in $shas; do
    has_status "$sha" && continue
    actions_covers "$sha" && continue
    run_one "$sha" || true
  done
}

plist="$HOME/Library/LaunchAgents/$LABEL.plist"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

launchd_install() {
  cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$ROOT/scripts/local-ci.sh</string><string>sweep</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH</string><key>LOCAL_CI_REPO</key><string>$REPO</string></dict>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$STATE/sweep.log</string>
  <key>StandardErrorPath</key><string>$STATE/sweep.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
}

launchd_uninstall() {
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$plist"
}

# Linux: oneshot service + timer in the user manager. Keeps running while logged out only with
# lingering (`loginctl enable-linger`). A sweep stopped by the 4 h cap or by `uninstall` gets
# SIGTERM, so run_one's trap marks the commit under test "error".
systemd_install() {
  mkdir -p "$units"
  cat >"$units/$LABEL.service" <<EOF
[Unit]
Description=EFK local-ci sweep (scripts/local-ci.sh posts the $CONTEXT commit status)

[Service]
Type=oneshot
ExecStart="$ROOT/scripts/local-ci.sh" sweep
Environment="PATH=$PATH" "LOCAL_CI_REPO=$REPO"
StandardOutput=append:$STATE/sweep.log
StandardError=append:$STATE/sweep.log
Nice=10
TimeoutStartSec=4h
EOF
  cat >"$units/$LABEL.timer" <<EOF
[Unit]
Description=Run $LABEL.service every 10 min

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable "$LABEL.timer"
  # OnBootSec is already past after boot, so (re)starting the timer sweeps now, like RunAtLoad.
  systemctl --user restart "$LABEL.timer"
}

systemd_uninstall() {
  systemctl --user disable --now "$LABEL.timer" 2>/dev/null || true
  systemctl --user stop "$LABEL.service" 2>/dev/null || true
  systemctl --user reset-failed "$LABEL.service" "$LABEL.timer" 2>/dev/null || true
  rm -f "$units/$LABEL.service" "$units/$LABEL.timer"
  systemctl --user daemon-reload 2>/dev/null || true
}

case "${1:-}" in
  run) run_one "${2:?usage: local-ci.sh run <pr|sha>}" ;;
  sweep) sweep ;;
  heads) heads ;;
  install)
    if [ "$(uname -s)" = Darwin ]; then launchd_install; else systemd_install; fi
    echo "installed $LABEL (sweep every 10 min, log $STATE/sweep.log)" ;;
  uninstall)
    if [ "$(uname -s)" = Darwin ]; then launchd_uninstall; else systemd_uninstall; fi
    echo "uninstalled $LABEL" ;;
  *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
