#!/bin/sh
# Tests for scripts/local-ci.sh install/uninstall: stub uname, systemctl and launchctl, temp HOME.
# Never reaches the real service manager or GitHub (LOCAL_CI_REPO is set, so no gh call).
set -u
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
script=$here/local-ci.sh
fails=0
T=$(mktemp -d "${TMPDIR:-/tmp}/efk-local-ci-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- stubs: uname prints $STUB_OS; systemctl/launchctl append their argv to $STUB_LOG ---
mkdir -p "$T/bin" "$T/home"
printf '#!/bin/sh\necho "$STUB_OS"\n' >"$T/bin/uname"
for c in systemctl launchctl; do printf '#!/bin/sh\necho "%s $*" >>"$STUB_LOG"\n' "$c" >"$T/bin/$c"; done
chmod +x "$T/bin/"*
# Bogus runtime dir and bus: even a real systemctl could not reach the user's manager.
export PATH="$T/bin:$PATH" HOME="$T/home" STUB_LOG="$T/stub.log" LOCAL_CI_REPO=o/r \
	LOCAL_CI_HOME="$T/state" XDG_RUNTIME_DIR="$T/run" DBUS_SESSION_BUS_ADDRESS="unix:path=$T/nobus"
unset XDG_CONFIG_HOME
svc=$T/home/.config/systemd/user/dev.efk.local-ci.service
tmr=$T/home/.config/systemd/user/dev.efk.local-ci.timer
plist=$T/home/Library/LaunchAgents/dev.efk.local-ci.plist
lci() { : >"$STUB_LOG"; bash "$script" "$@" >"$T/out" 2>&1; rc=$?; }

# --- Linux: systemd --user service + timer ---
export STUB_OS=Linux
lci install
check "linux install exits 0" '[ $rc = 0 ]'
check "service runs sweep from this checkout" 'grep -qxF "ExecStart=\"$root/scripts/local-ci.sh\" sweep" "$svc"'
check "service is oneshot, nice 10, capped at 4h" 'grep -qx "Type=oneshot" "$svc" && grep -qx "Nice=10" "$svc" && grep -qx "TimeoutStartSec=4h" "$svc"'
check "service bakes PATH and repo" 'grep -qxF "Environment=\"PATH=$PATH\" \"LOCAL_CI_REPO=o/r\"" "$svc"'
check "service appends to sweep.log" 'grep -qxF "StandardOutput=append:$T/state/sweep.log" "$svc" && grep -qxF "StandardError=append:$T/state/sweep.log" "$svc"'
check "timer: 2 min after boot, then every 10 min" 'grep -qx "OnBootSec=2min" "$tmr" && grep -qx "OnUnitActiveSec=10min" "$tmr" && grep -qx "WantedBy=timers.target" "$tmr"'
check "install: daemon-reload, enable, restart (in order)" '[ "$(cat "$STUB_LOG")" = "$(printf "systemctl --user daemon-reload\nsystemctl --user enable dev.efk.local-ci.timer\nsystemctl --user restart dev.efk.local-ci.timer")" ]'
check "install: no launchctl on linux" '! grep -q launchctl "$STUB_LOG"'
lci uninstall
check "linux uninstall exits 0" '[ $rc = 0 ]'
check "uninstall: unit files removed" '[ ! -e "$svc" ] && [ ! -e "$tmr" ]'
check "uninstall: timer disabled, service stopped, units reloaded" 'grep -qx "systemctl --user disable --now dev.efk.local-ci.timer" "$STUB_LOG" && grep -qx "systemctl --user stop dev.efk.local-ci.service" "$STUB_LOG" && grep -qx "systemctl --user daemon-reload" "$STUB_LOG"'

# --- macOS: launchd agent (behavior unchanged) ---
export STUB_OS=Darwin
mkdir -p "$T/home/Library/LaunchAgents"
lci install
check "darwin install writes plist and bootstraps" '[ $rc = 0 ] && grep -qF "<string>$root/scripts/local-ci.sh</string><string>sweep</string>" "$plist" && grep -q "^launchctl bootstrap gui/" "$STUB_LOG"'
check "darwin install: no systemd units" '! grep -q systemctl "$STUB_LOG" && [ ! -e "$svc" ]'
lci uninstall
check "darwin uninstall removes plist" '[ $rc = 0 ] && [ ! -e "$plist" ]'

# --- fork code never runs on this machine ---
# Fixture: origin has main (A) and same-repo branch feat (B). C exists only in the clone, under a
# stale refs/remotes/origin/pr/9 ref, like a fork head fetched by an older local-ci.
G="git -c user.name=t -c user.email=t@t -c init.defaultBranch=main -c commit.gpgsign=false"
$G init -q --bare "$T/origin.git"
$G clone -q "$T/origin.git" "$T/clone" 2>/dev/null
(cd "$T/clone" && $G commit -q --allow-empty -m A && $G push -q origin HEAD:main &&
	$G checkout -q -b feat && $G commit -q --allow-empty -m B && $G push -q origin feat &&
	$G checkout -q --detach main && $G commit -q --allow-empty -m C &&
	$G update-ref refs/remotes/origin/pr/9 HEAD && $G checkout -q main)
A=$(git -C "$T/clone" rev-parse origin/main); B=$(git -C "$T/clone" rev-parse origin/feat)
C=$(git -C "$T/clone" rev-parse refs/remotes/origin/pr/9)
# stub gh: logs argv; prints what its -q filter would; POST statuses succeed silently
cat >"$T/bin/gh" <<EOF
#!/bin/sh
echo "gh \$*" >>"\$STUB_LOG"
case "\$*" in
  "pr list"*) printf '$B false\n$C true\n' ;;
  "api repos/o/r/branches/main"*) echo $A ;;
  "pr view 5 "*) echo "$B false" ;;
  "pr view 7 "*) echo "$C true" ;;
  "pr view 8 "*) exit 1 ;;
esac
EOF
chmod +x "$T/bin/gh"
export LOCAL_CI_ROOT="$T/clone"
lci heads
check "heads: same-repo PR heads and main, never a fork's" '[ $rc = 0 ] && [ "$(cat "$T/out")" = "$(printf "%s\n%s\n" "$A" "$B" | sort)" ]'
check "heads asks gh for origin and 200 PRs" 'grep -q -- "--limit 200 --json headRefOid,isCrossRepository" "$STUB_LOG"'
lci run 7
check "run refuses a fork PR before any worktree or commit status" '[ $rc = 2 ] && grep -q "from a fork" "$T/out" && ! grep -q "statuses" "$STUB_LOG" && ! ls "$T/state" | grep -q "^wt-"'
lci run 8
check "run refuses a PR whose origin it cannot read" '[ $rc = 2 ] && grep -q "from a fork" "$T/out"'
lci run "$C"
check "run refuses a raw sha that is on no branch of origin" '[ $rc = 2 ] && grep -q "not on a branch" "$T/out" && ! grep -q "statuses" "$STUB_LOG"'
# offline: fetch --prune cannot drop the stale ref, so the origin/pr/* exclusion must hold on its own
git -C "$T/clone" update-ref refs/remotes/origin/pr/9 "$C"; mv "$T/origin.git" "$T/origin.off"
lci run "$C"
check "run refuses a stale origin/pr/* head even when origin is unreachable" '[ $rc = 2 ] && grep -q "not on a branch" "$T/out"'
mv "$T/origin.off" "$T/origin.git"
lci run 5
check "run takes a same-repo PR past the guards to the gates" 'grep -q "statuses/$B" "$STUB_LOG" && ! grep -q "refusing" "$T/out"'
lci sweep
check "sweep runs main and the same-repo head, never the fork head" 'grep -q "statuses/$A" "$STUB_LOG" && grep -q "statuses/$B" "$STUB_LOG" && ! grep -q "statuses/$C" "$STUB_LOG"'
unset LOCAL_CI_ROOT

[ $fails -eq 0 ] && echo "PASS" || { echo "$fails FAILED"; cat "$T/out"; exit 1; }
