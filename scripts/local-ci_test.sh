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
lci() { : >"$STUB_LOG"; bash "$script" "$1" >"$T/out" 2>&1; rc=$?; }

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

[ $fails -eq 0 ] && echo "PASS" || { echo "$fails FAILED"; cat "$T/out"; exit 1; }
