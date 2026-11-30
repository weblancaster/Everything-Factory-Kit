#!/bin/sh
# Tests for scripts/hooks/post-merge.sh using a temp repo, stubs (uname, go, bun, cargo, mv, rm,
# dpkg-deb, dpkg-query, sudo, pgrep, setsid, systemd-run) and temp install dirs. The uname stub prints Darwin unless
# STUB_UNAME says otherwise, so the first cases take the macOS path; `linux: ` cases run as Linux.
set -u
# Git exports GIT_DIR and GIT_INDEX_FILE to hooks (linked worktrees); drop them so every git below acts on
# the temp repos, never on the repository that started this script (scripts/gitenv_test.sh).
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_NAMESPACE
here=$(cd "$(dirname "$0")" && pwd)
hook=$here/post-merge.sh
fails=0
T=$(mktemp -d "${TMPDIR:-/tmp}/efk-hook-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- stubs ---
mkdir -p "$T/bin"
cat >"$T/bin/go" <<'S'
#!/bin/sh
if [ "$1" = env ]; then
	if [ "${STUB_UNAME:-Darwin}" = Linux ]; then [ "$2" = GOOS ] && echo linux || echo amd64
	else [ "$2" = GOOS ] && echo darwin || echo arm64; fi
	exit 0
fi
while [ $# -gt 0 ]; do [ "$1" = -o ] && { mkdir -p "$(dirname "$2")"; : >"$2"; }; shift; done
exit 0
S
cat >"$T/bin/bun" <<'S'
#!/bin/sh
echo "bun $*" >>"$STUB_LOG"
if [ "$1 $2" = "run tauri:build" ]; then
	echo "SHA=$EFK_BUILD_SHA NUM=$EFK_BUILD_NUM" >>"$STUB_LOG"
	[ -n "${STUB_BUILD_SLEEP:-}" ] && sleep "$STUB_BUILD_SLEEP"
	[ "${STUB_BUILD_FAIL:-}" = 1 ] && { echo "stub bun: tauri:build failed" >&2; exit 1; }
	b=src-tauri/target/release/bundle/macos/EFK.app/Contents
	mkdir -p "$b" && echo "$EFK_BUILD_SHA" >"$b/sha"
	d=src-tauri/target/release/bundle/deb
	mkdir -p "$d"
	i=0
	while [ "$i" -lt "${STUB_DEB_COUNT:-1}" ]; do echo "$EFK_BUILD_SHA" >"$d/EFK_0.1.${i}_amd64.deb"; i=$((i + 1)); done
fi
exit 0
S
printf '#!/bin/sh\nexit 0\n' >"$T/bin/cargo"
# mv stub: fail when destination matches $STUB_MV_FAIL (basename)
cat >"$T/bin/mv" <<'S'
#!/bin/sh
for last; do :; done
# fails only once per test (marker file) so recovery mvs can succeed; STUB_MV_FAIL_REPEAT=1 fails every time
if [ -n "${STUB_MV_FAIL:-}" ] && [ "$(basename "$last")" = "$STUB_MV_FAIL" ] && { [ "${STUB_MV_FAIL_REPEAT:-}" = 1 ] || mkdir "$STUB_LOG.mvfail.$STUB_MV_FAIL" 2>/dev/null; }; then echo "stub mv fail $last" >&2; exit 1; fi
exec /bin/mv "$@"
S
# rm stub: the second rm naming $STUB_RM_FAIL (basename) fails; the first one passes
cat >"$T/bin/rm" <<'S'
#!/bin/sh
if [ -n "${STUB_RM_FAIL:-}" ]; then
	for a; do
		[ "$(basename "$a")" = "$STUB_RM_FAIL" ] || continue
		if ! mkdir "$STUB_LOG.rmfail.$STUB_RM_FAIL" 2>/dev/null; then echo "stub rm fail $a" >&2; exit 1; fi
	done
fi
exec /bin/rm "$@"
S
cat >"$T/bin/uname" <<'S'
#!/bin/sh
echo "${STUB_UNAME:-Darwin}"
S
# dpkg-deb stub: -x <deb> <dir> writes a fake payload carrying the SHA read from the fake .deb
cat >"$T/bin/dpkg-deb" <<'S'
#!/bin/sh
[ "$1" = -x ] || exit 2
deb=$2 dir=$3
sha=$(cat "$deb") || exit 2
mkdir -p "$dir/usr/bin" "$dir/usr/share/applications"
if [ "${STUB_DEB_FAIL:-}" = 1 ]; then echo partial >"$dir/partial"; echo "stub dpkg-deb: extraction failed" >&2; exit 2; fi
printf '#!/bin/sh\n# SHA=%s\nexit 0\n' "$sha" >"$dir/usr/bin/efk-desktop"
printf '#!/bin/sh\necho "payload-efk $* sha=%s" >>"$STUB_LOG"\n[ "${STUB_SYNC_FAIL:-}" = 1 ] && exit 1\nexit 0\n' "$sha" >"$dir/usr/bin/efk"
chmod +x "$dir/usr/bin/efk-desktop"
[ "${STUB_DEB_NOEFK:-}" = 1 ] || chmod +x "$dir/usr/bin/efk"
printf '[Desktop Entry]\nCategories=\nExec=efk-desktop\nStartupWMClass=efk-desktop\nIcon=efk-desktop\nName=EFK\nTerminal=false\nType=Application\n' >"$dir/usr/share/applications/EFK.desktop"
for i in 32x32 128x128 256x256@2; do
	mkdir -p "$dir/usr/share/icons/hicolor/$i/apps" && echo "icon $i" >"$dir/usr/share/icons/hicolor/$i/apps/efk-desktop.png"
done
exit 0
S
cat >"$T/bin/dpkg-query" <<'S'
#!/bin/sh
[ "${STUB_SYSTEM_PKG:-}" = 1 ] && { printf 'install ok installed'; exit 0; }
exit 1
S
cat >"$T/bin/sudo" <<'S'
#!/bin/sh
echo "sudo $*" >>"$STUB_SUDO_LOG"
exit 1
S
cat >"$T/bin/pgrep" <<'S'
#!/bin/sh
[ "${STUB_PGREP:-}" = 1 ]
S
# setsid stub (setsid is util-linux, absent on macOS): forks first when this process is already a
# process-group leader, as util-linux setsid does, then starts a new session and execs its arguments
cat >"$T/bin/setsid" <<'S'
#!/bin/sh
exec python3 -c '
import os, sys
if os.getpgrp() == os.getpid() and os.fork() > 0:
    sys.exit(0)
os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])
' "$@"
S
# systemd-run stub: logs its argv; STUB_SYSTEMD_RUN_FAIL=probe fails the probe (last argument true),
# =launch fails a launch (arguments include --desktop-worker) and then writes $STUB_LOG.launchfail;
# otherwise drops its leading options and execs the rest
cat >"$T/bin/systemd-run" <<'S'
#!/bin/sh
echo "systemd-run $*" >>"$STUB_LOG"
for last; do :; done
if [ "${STUB_SYSTEMD_RUN_FAIL:-}" = probe ] && [ "$last" = true ]; then exit 1; fi
if [ "${STUB_SYSTEMD_RUN_FAIL:-}" = launch ]; then
	for a; do
		if [ "$a" = --desktop-worker ]; then
			echo "stub systemd-run: launch failed" >&2
			: >"$STUB_LOG.launchfail"
			exit 1
		fi
	done
fi
while [ $# -gt 0 ]; do
	case $1 in --*) shift ;; *) break ;; esac
done
exec "$@"
S
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" STUB_LOG="$T/stub.log" STUB_SUDO_LOG="$T/sudo.log" EFK_DESKTOP_INSTALL_DIR="$T/apps" EFK_HOOK_FOREGROUND=1
unset EFK_HOOK_SKIP_DESKTOP STUB_MV_FAIL STUB_MV_FAIL_REPEAT STUB_RM_FAIL STUB_BUILD_SLEEP STUB_BUILD_FAIL STUB_DEB_COUNT STUB_DEB_FAIL STUB_DEB_NOEFK STUB_SYNC_FAIL STUB_SYSTEM_PKG STUB_PGREP STUB_UNAME STUB_SYSTEMD_RUN_FAIL XDG_DATA_HOME

# --- temp repo ---
R=$T/repo
git init -q -b main "$R"
cd "$R" || exit 1
git config user.email t@t; git config user.name t
mkdir -p scripts/hooks desktop docs
cp "$hook" scripts/hooks/post-merge.sh
printf 'build:\n\tmkdir -p dist && printf "#!/bin/sh\\nexit 0\\n" > dist/efk && chmod +x dist/efk\n' >Makefile
printf 'dist/\n' >.gitignore
echo a >docs/a.md; echo a >desktop/a.txt
git add -A && git commit -qm init
G=$(git rev-parse --git-common-dir)
LOG=$G/efk-hook-desktop.log

# NOTE: VAR=x func leaks VAR in POSIX sh; tests use (export VAR=x; func) subshells.
# commit a change to $1 and run the hook as after a merge (ORIG_HEAD = previous HEAD)
change_and_hook() {
	git update-ref ORIG_HEAD HEAD
	mkdir -p "$(dirname "$1")"; echo "$(date +%s%N)$$" >>"$1"
	git add -A && git commit -qm "c $1"
	: >"$STUB_LOG"
	sh scripts/hooks/post-merge.sh >"$T/out" 2>&1
	echo $? >"$T/rc"
}
installed() { cat "$EFK_DESKTOP_INSTALL_DIR/EFK.app/Contents/sha" 2>/dev/null; }

for p in desktop/x.ts design/x.css SKILLS/x.md go.mod; do
	change_and_hook "$p"
	check "predicate: $p triggers rebuild" '[ "$(installed)" = "$(git rev-parse HEAD)" ]'
done
check "hook exit 0" '[ "$(cat $T/rc)" = 0 ]'
check "env EFK_BUILD_SHA/NUM passed" 'grep -q "SHA=$(git rev-parse HEAD) NUM=$(git rev-list --count HEAD)" "$STUB_LOG"'
check "bun install --frozen-lockfile" 'grep -q "bun install --frozen-lockfile" "$STUB_LOG"'
check "second install replaces, no nesting" '[ ! -e "$EFK_DESKTOP_INSTALL_DIR/EFK.app/EFK.app" ] && [ ! -e "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.old" ] && [ ! -e "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.new" ]'

prev=$(installed)
change_and_hook docs/b.md
check "predicate: docs-only skips" 'grep -q "no desktop-relevant changes" "$T/out" && [ ! -s "$STUB_LOG" ] && [ "$(installed)" = "$prev" ]'

git update-ref -d ORIG_HEAD; : >"$STUB_LOG"
sh scripts/hooks/post-merge.sh >"$T/out" 2>&1
check "missing ORIG_HEAD rebuilds" 'grep -q tauri:build "$STUB_LOG"'

(export EFK_HOOK_SKIP_DESKTOP=1; change_and_hook desktop/s.ts)
check "EFK_HOOK_SKIP_DESKTOP=1 skips" 'grep -q "skipped (EFK_HOOK_SKIP_DESKTOP=1)" "$T/out" && [ ! -s "$STUB_LOG" ]'

prev=$(installed)
(export STUB_MV_FAIL=.EFK.app.old; change_and_hook desktop/f1.ts)
check "backup mv failure stops, old app intact" '[ "$(installed)" = "$prev" ] && [ ! -e "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.new" ] && grep -q "backup mv failed" "$LOG"'

(export STUB_MV_FAIL=EFK.app; change_and_hook desktop/f2.ts)
check "final mv failure restores old app" '[ "$(installed)" = "$prev" ] && [ ! -e "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.old" ] && grep -q "restoring old app" "$LOG"'

/bin/mv "$EFK_DESKTOP_INSTALL_DIR/EFK.app" "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.old"
change_and_hook desktop/r.ts
check "interrupted swap recovered then installed" 'grep -q "restoring interrupted swap" "$LOG" && [ "$(installed)" = "$(git rev-parse HEAD)" ] && [ ! -e "$EFK_DESKTOP_INSTALL_DIR/.EFK.app.old" ]'

# lock held by a live pid -> pending recorded; holder later builds it
sleep 30 & live=$!
mkdir "$G/efk-desktop.lock"; echo $live >"$G/efk-desktop.lock/pid"
change_and_hook desktop/l.ts
want=$(git rev-parse HEAD)
check "live lock: pending recorded, no build" '[ "$(cat $G/efk-desktop-pending)" = "$want" ] && [ ! -s "$STUB_LOG" ]'
kill $live 2>/dev/null; wait $live 2>/dev/null
# simulate the holder finishing: a worker run (holder of a stale lock) builds the pending SHA
git update-ref ORIG_HEAD HEAD; : >"$STUB_LOG"
sh scripts/hooks/post-merge.sh --desktop-worker "$(git rev-parse HEAD~1)" >>"$LOG" 2>&1
check "stale lock removed" 'grep -q "removing stale lock" "$LOG" && [ ! -e "$G/efk-desktop.lock" ]'
check "pending SHA built after holder finishes" '[ "$(installed)" = "$want" ] && [ ! -e "$G/efk-desktop-pending" ]'

# real concurrency: a slow background worker holds the lock, second request queued then built
change_and_hook desktop/c1.ts; first=$(git rev-parse HEAD)
git commit -q --allow-empty -m c2; second=$(git rev-parse HEAD)
STUB_BUILD_SLEEP=2 sh scripts/hooks/post-merge.sh --desktop-worker "$first" >>"$LOG" 2>&1 &
w=$!; sleep 1
sh scripts/hooks/post-merge.sh --desktop-worker "$second" >>"$LOG" 2>&1
wait $w
check "concurrent request built by lock holder" '[ "$(installed)" = "$second" ] && [ ! -e "$G/efk-desktop.lock" ]'

# --- macOS regression: exact lines of the pre-Linux hook, under STUB_UNAME=Darwin ---
(export STUB_UNAME=Darwin; change_and_hook desktop/d1.ts)
check "darwin: desktop-relevant change builds and installs" '[ "$(installed)" = "$(git rev-parse HEAD)" ] && grep -qxF "[efk hook] desktop: building $(git rev-parse HEAD)" "$LOG" && grep -qxF "[efk hook] desktop: installed EFK.app build $(git rev-list --count HEAD) ($(git rev-parse HEAD)) to $T/apps" "$LOG" && ! grep -q "desktop: done\|desktop: FAILED" "$LOG"'
prev=$(installed)
(export STUB_UNAME=Darwin; change_and_hook docs/d2.md)
check "darwin: docs-only change skips" '[ "$(grep -c "desktop" "$T/out")" = 1 ] && grep -qxF "[efk hook] desktop: no desktop-relevant changes; skipped" "$T/out" && [ ! -s "$STUB_LOG" ] && [ "$(installed)" = "$prev" ]'
# a PATH without cargo: stubs copied, real tools symlinked
mkdir -p "$T/nocargo"
for t in sh git make dirname basename cat date mkdir cp mv rm sleep kill grep sed tail readlink mktemp chmod ln id wc head tr; do
	src=$(command -v $t) && [ ! -e "$T/bin/$t" ] && ln -s "$src" "$T/nocargo/$t"
done
for t in go bun uname mv rm dpkg-deb dpkg-query sudo pgrep; do cp "$T/bin/$t" "$T/nocargo/$t"; done
check "darwin: fixture PATH has no cargo" '! PATH="$T/nocargo" command -v cargo >/dev/null'
(export STUB_UNAME=Darwin PATH="$T/nocargo"; change_and_hook desktop/d3.ts)
check "darwin: missing tool skips" '[ "$(cat $T/rc)" = 0 ] && grep -qxF "[efk hook] desktop: skipped (cargo not found)" "$T/out" && [ ! -s "$STUB_LOG" ]'
(export STUB_UNAME=Darwin STUB_PGREP=1; change_and_hook desktop/d4.ts)
check "darwin: running app is reported" 'grep -qxF "[efk hook] desktop: EFK is running; restart EFK to use build $(git rev-parse HEAD)" "$LOG"'

# --- Linux ---
# lx: run a command as Linux with a temp HOME and install dir; lhook: one hook run with a fresh log
lx() { ( export STUB_UNAME=Linux HOME="$T/home" EFK_DESKTOP_INSTALL_DIR="$T/lib"; unset XDG_DATA_HOME; "$@" ); }
lhook() { : >"$LOG"; /bin/rm -rf "$STUB_LOG".mvfail.* "$STUB_LOG".rmfail.*; lx change_and_hook "$1"; }
lin_installed() { sed -n 's/^# SHA=//p' "$T/lib/efk-desktop/usr/bin/efk-desktop" 2>/dev/null; }
head_sha() { git rev-parse HEAD; }
terminal_line() { grep '^\[efk hook\] desktop: \(done\|FAILED\) ' "$LOG"; }
done_line() { [ "$(terminal_line)" = "[efk hook] desktop: done $(head_sha)" ]; }
failed_line() { [ "$(terminal_line)" = "[efk hook] desktop: FAILED $(head_sha) ($1)" ]; }
A=$T/lib/efk-desktop
H=$T/home
MAC=$(installed)
/bin/rm -f "$T/sudo.log"

lhook desktop/l1.ts
check "linux: installs the app of HEAD, exit 0, deb-only build" '[ "$(cat $T/rc)" = 0 ] && [ "$(lin_installed)" = "$(head_sha)" ] && grep -qxF "bun run tauri:build --bundles deb" "$STUB_LOG" && grep -q "SHA=$(head_sha) NUM=$(git rev-list --count HEAD)" "$STUB_LOG" && done_line'
check "linux: sidecar built as dist/efk-linux-amd64" '[ -f "$G/efk-desktop-build/dist/efk-linux-amd64" ]'
check "linux: EFK.desktop Exec and Icon point into the install dir" 'grep -qxF "Exec=\"$A/usr/bin/efk-desktop\"" "$H/.local/share/applications/EFK.desktop" && grep -qxF "Icon=$A/usr/share/icons/hicolor/128x128/apps/efk-desktop.png" "$H/.local/share/applications/EFK.desktop" && [ "$(grep -c "^Exec=" "$H/.local/share/applications/EFK.desktop")" = 1 ]'
check "linux: ~/.local/bin/efk-desktop links to the installed binary" '[ -L "$H/.local/bin/efk-desktop" ] && [ "$(readlink "$H/.local/bin/efk-desktop")" = "$A/usr/bin/efk-desktop" ]'
check "linux: installed sidecar ran install-self with --restart-daemons" 'grep -qxF "payload-efk install-self --to $H/.efk/bin --skills none --restart-daemons sha=$(head_sha)" "$STUB_LOG" && grep -qxF "[efk hook] desktop: ~/.efk/bin/efk synced to $(head_sha)" "$LOG"'
check "linux: no EFK.app is installed" '[ -z "$(find "$T/lib" "$H" -name "EFK.app" 2>/dev/null)" ] && [ "$(installed)" = "$MAC" ]'
check "linux: EFK.desktop keeps every other line and adds the marker" 'grep -v -e "^Exec=" -e "^Icon=" "$A/usr/share/applications/EFK.desktop" >"$T/exp" && grep -v -e "^Exec=" -e "^Icon=" -e "^X-EFK-Managed=" "$H/.local/share/applications/EFK.desktop" >"$T/got" && cmp -s "$T/exp" "$T/got" && grep -qx "StartupWMClass=efk-desktop" "$H/.local/share/applications/EFK.desktop" && [ "$(grep -cx "X-EFK-Managed=post-merge-hook" "$H/.local/share/applications/EFK.desktop")" = 1 ]'

# a second install rewrites the managed EFK.desktop, leaves the right link, replaces the app
echo "junk=1" >>"$H/.local/share/applications/EFK.desktop"
lnk_before=$(ls -l "$H/.local/bin/efk-desktop")
lhook docs/l2.md
check "linux: a docs-only change still rebuilds" '[ "$(cat $T/rc)" = 0 ] && [ "$(lin_installed)" = "$(head_sha)" ] && done_line'
check "linux: second install replaces, no nesting, no .new/.old" '[ ! -e "$T/lib/.efk-desktop.new" ] && [ ! -e "$T/lib/.efk-desktop.old" ] && [ ! -e "$A/efk-desktop" ] && [ ! -e "$A/usr/usr" ]'
check "linux: second install rewrites a marked EFK.desktop, keeps the link" '! grep -q "junk=1" "$H/.local/share/applications/EFK.desktop" && [ "$(ls -l "$H/.local/bin/efk-desktop")" = "$lnk_before" ] && ! grep -q "desktop: kept" "$LOG"'

# stale .deb from an earlier build is not counted
: >"$G/efk-desktop-build/desktop/src-tauri/target/release/bundle/deb/EFK_stale.deb"
lhook desktop/l3.ts
check "linux: a stale .deb in bundle/deb is removed before the build" '[ "$(lin_installed)" = "$(head_sha)" ] && done_line && ! grep -q "expected one .deb" "$LOG"'

# running app
(export STUB_PGREP=1; lhook desktop/l4.ts)
check "linux: running app is reported" 'grep -qxF "[efk hook] desktop: EFK is running; restart EFK to use build $(head_sha)" "$LOG" && done_line'

# system package
(export STUB_SYSTEM_PKG=1; lhook desktop/l5.ts)
check "linux: system package logs sudo apt remove efk" 'grep -q "sudo apt remove efk" "$LOG" && grep -q "/usr/bin/efk-desktop" "$LOG" && done_line'
lhook desktop/l5b.ts
check "linux: no system package, no apt note" '! grep -q "apt remove" "$LOG"'

# build / bundle failures keep the previous app and run no sync
prev=$(lin_installed)
(export STUB_BUILD_FAIL=1; lhook desktop/f1.ts)
check "linux: build failure keeps the app, no sync, exit 0, (build)" '[ "$(cat $T/rc)" = 0 ] && [ "$(lin_installed)" = "$prev" ] && ! grep -q payload-efk "$STUB_LOG" && failed_line build'
(export STUB_DEB_COUNT=0; lhook desktop/f2.ts)
check "linux: no .deb is (bundle)" '[ "$(lin_installed)" = "$prev" ] && grep -q "desktop: expected one .deb, found 0" "$LOG" && failed_line bundle && ! grep -q payload-efk "$STUB_LOG"'
(export STUB_DEB_COUNT=2; lhook desktop/f3.ts)
check "linux: two .deb files is (bundle)" '[ "$(lin_installed)" = "$prev" ] && grep -q "desktop: expected one .deb, found 2" "$LOG" && failed_line bundle'

# install failures
(export STUB_DEB_FAIL=1; lhook desktop/f4.ts)
check "linux: extraction failure keeps the app, no .new, (install)" '[ "$(cat $T/rc)" = 0 ] && [ "$(lin_installed)" = "$prev" ] && [ ! -e "$T/lib/.efk-desktop.new" ] && failed_line install && ! grep -q payload-efk "$STUB_LOG"'
(export STUB_DEB_NOEFK=1; lhook desktop/f5.ts)
check "linux: payload without an executable efk is (install)" '[ "$(lin_installed)" = "$prev" ] && [ ! -e "$T/lib/.efk-desktop.new" ] && failed_line install'
(export STUB_MV_FAIL=efk-desktop; lhook desktop/f6.ts)
check "linux: final mv failure restores the previous app" '[ "$(lin_installed)" = "$prev" ] && [ ! -e "$T/lib/.efk-desktop.old" ] && [ ! -e "$T/lib/.efk-desktop.new" ] && failed_line install && ! grep -q payload-efk "$STUB_LOG"'
(export STUB_MV_FAIL=efk-desktop STUB_MV_FAIL_REPEAT=1; lhook desktop/f7.ts)
check "linux: final mv failure with failed restore keeps .old, (install)" '[ "$(cat $T/rc)" = 0 ] && [ -e "$T/lib/.efk-desktop.old" ] && [ ! -e "$A" ] && grep -q "desktop: could not restore $T/lib/.efk-desktop.old; the previous app is at $T/lib/.efk-desktop.old" "$LOG" && failed_line install'
lhook desktop/f8.ts
check "linux: the next run restores the interrupted swap, then installs" 'grep -q "restoring interrupted swap" "$LOG" && [ "$(lin_installed)" = "$(head_sha)" ] && [ ! -e "$T/lib/.efk-desktop.old" ] && done_line'
/bin/mv "$A" "$T/lib/.efk-desktop.old"
lhook desktop/f9.ts
check "linux: an interrupted swap is recovered, then installed" 'grep -q "restoring interrupted swap" "$LOG" && [ "$(lin_installed)" = "$(head_sha)" ] && [ ! -e "$T/lib/.efk-desktop.old" ] && done_line'

# removing .old fails after a successful swap: the install counts
(export STUB_RM_FAIL=.efk-desktop.old; lhook desktop/g1.ts)
check "linux: failing to remove .old still counts as installed" '[ "$(lin_installed)" = "$(head_sha)" ] && grep -q "desktop: could not remove $T/lib/.efk-desktop.old" "$LOG" && done_line && grep -q payload-efk "$STUB_LOG"'
lhook desktop/g2.ts
check "linux: the next run clears a leftover .old" '[ ! -e "$T/lib/.efk-desktop.old" ] && done_line'

# sync failure
(export STUB_SYNC_FAIL=1; lhook desktop/s1.ts)
check "linux: sync failure logs the manual command, exit 0, (sync)" '[ "$(cat $T/rc)" = 0 ] && [ "$(lin_installed)" = "$(head_sha)" ] && grep -qxF "[efk hook] desktop: efk sync FAILED; run $A/usr/bin/efk install-self --to $H/.efk/bin --skills none --restart-daemons" "$LOG" && failed_line sync'

# launchers the hook did not write
/bin/rm -rf "$H/.local/share/applications" "$H/.local/bin/efk-desktop"
mkdir -p "$H/.local/share/applications"
printf '[Desktop Entry]\nName=Mine\n' >"$H/.local/share/applications/EFK.desktop"
echo "my own launcher" >"$H/.local/bin/efk-desktop"
cksum "$H/.local/share/applications/EFK.desktop" "$H/.local/bin/efk-desktop" >"$T/ck1"
lhook desktop/k1.ts
cksum "$H/.local/share/applications/EFK.desktop" "$H/.local/bin/efk-desktop" >"$T/ck2"
check "linux: foreign EFK.desktop and efk-desktop stay byte for byte, sync still runs" 'cmp -s "$T/ck1" "$T/ck2" && [ ! -L "$H/.local/bin/efk-desktop" ] && grep -qxF "[efk hook] desktop: kept $H/.local/share/applications/EFK.desktop (not written by this hook)" "$LOG" && grep -qxF "[efk hook] desktop: kept $H/.local/bin/efk-desktop (not written by this hook)" "$LOG" && grep -q payload-efk "$STUB_LOG" && done_line'

# a failed EFK.desktop write
/bin/rm -rf "$H/.local/share/applications" "$H/.local/bin/efk-desktop"
if [ "$(id -u)" = 0 ]; then mkdir -p "$H/.local/share"; : >"$H/.local/share/applications"; else mkdir -p "$H/.local/share/applications"; chmod 555 "$H/.local/share/applications"; fi
lhook desktop/k2.ts
check "linux: failed EFK.desktop write is logged, app installed, sync runs" 'grep -qxF "[efk hook] desktop: could not write $H/.local/share/applications/EFK.desktop" "$LOG" && [ "$(lin_installed)" = "$(head_sha)" ] && grep -q payload-efk "$STUB_LOG" && [ -L "$H/.local/bin/efk-desktop" ] && done_line'
chmod 755 "$H/.local/share/applications" 2>/dev/null; /bin/rm -rf "$H/.local/share/applications"

# exactly one terminal line per run was asserted by done_line/failed_line; sudo never ran
check "linux: the sudo stub is never called" '[ ! -e "$T/sudo.log" ]'

# other systems and unsupported paths
(export STUB_UNAME=FreeBSD; change_and_hook desktop/o1.ts)
check "linux: other systems are skipped (FreeBSD)" '[ "$(cat $T/rc)" = 0 ] && grep -qxF "[efk hook] desktop: skipped (no desktop install for FreeBSD)" "$T/out" && [ ! -s "$STUB_LOG" ]'
(export STUB_UNAME=Linux HOME="$T/home" EFK_DESKTOP_INSTALL_DIR="$T/l b"; change_and_hook desktop/o2.ts)
check "linux: install dir with a space is skipped, nothing built" '[ "$(cat $T/rc)" = 0 ] && grep -qxF "[efk hook] desktop: skipped (unsupported install path: $T/l b)" "$T/out" && [ ! -s "$STUB_LOG" ] && [ ! -e "$T/l b" ]'
(export STUB_UNAME=Linux HOME="$T/h ome" EFK_DESKTOP_INSTALL_DIR="$T/lib"; change_and_hook desktop/o3.ts)
check "linux: HOME with a space is skipped, nothing built" 'grep -qxF "[efk hook] desktop: skipped (unsupported install path: $T/h ome)" "$T/out" && [ ! -s "$STUB_LOG" ]'

# --- Linux: the background build runs in its own systemd user scope ---
# bhook: like lhook, but the hook launches the worker in the background; bwait: wait for the
# worker's terminal line (fail at once on FAILED), then for it to release its lock
bhook() { (unset EFK_HOOK_FOREGROUND; lhook "$1"); }
bwait() {
	i=0
	while [ $i -lt 100 ]; do
		done_line && break
		grep -q '^\[efk hook\] desktop: FAILED ' "$LOG" && return 1
		sleep 0.2; i=$((i + 1))
	done
	[ $i -lt 100 ] || return 1
	i=0
	while [ -e "$G/efk-desktop.lock" ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
	return 0
}
# fixture PATH: every stub, real tools symlinked, minus the tool named in $2
mkfix() {
	mkdir -p "$1"
	for t in sh git make dirname basename cat date mkdir cp mv rm sleep kill grep sed tail readlink mktemp chmod ln id wc head tr nohup; do
		src=$(command -v $t) || continue
		case $src in /*) ;; *) continue ;; esac
		[ ! -e "$T/bin/$t" ] && ln -s "$src" "$1/$t"
	done
	for f in "$T/bin/"*; do [ "$(basename "$f")" = "$2" ] || cp "$f" "$1/"; done
}
FALLBACK="[efk hook] desktop: no systemd user scope or setsid; the build shares this process's cgroup and process group"

bhook desktop/b1.ts; bwait; w=$?
check "linux: background build runs in a systemd user scope" '[ $w = 0 ] && [ "$(cat $T/rc)" = 0 ] && grep -q -e "--user --scope" "$STUB_LOG" && grep -q -e "--desktop-worker $(head_sha)" "$STUB_LOG" && [ "$(lin_installed)" = "$(head_sha)" ] && done_line && ! grep -qxF "$FALLBACK" "$LOG"'

# the hook runs in its own process group (setsid stub); the group is killed once the worker is launched
: >"$LOG"; /bin/rm -f "$T/hookpid"
git update-ref ORIG_HEAD HEAD
echo "$(date +%s%N)$$" >>desktop/b2.ts; git add -A && git commit -qm "c b2"
: >"$STUB_LOG"
(unset EFK_HOOK_FOREGROUND; lx env STUB_BUILD_SLEEP=2 setsid sh -c 'echo $$ >"$1/hookpid"; exec sh scripts/hooks/post-merge.sh >"$1/out" 2>&1' sh "$T") &
i=0
while [ $i -lt 100 ] && ! grep -q -e "--desktop-worker" "$STUB_LOG"; do sleep 0.1; i=$((i + 1)); done
pg=$(cat "$T/hookpid" 2>/dev/null)
launched=0; grep -q -e "--desktop-worker" "$STUB_LOG" && launched=1
[ -n "$pg" ] && kill -KILL -- "-$pg" 2>/dev/null
bwait; w=$?
check "linux: killing the hook's process group does not stop the build" '[ $launched = 1 ] && [ -n "$pg" ] && [ $w = 0 ] && done_line && [ "$(lin_installed)" = "$(head_sha)" ]'

(export STUB_SYSTEMD_RUN_FAIL=probe; bhook desktop/b3.ts); bwait; w=$?
check "linux: no systemd user scope falls back to nohup" '[ $w = 0 ] && grep -qxF "$FALLBACK" "$LOG" && ! grep -q -e "--desktop-worker" "$STUB_LOG" && done_line'

mkfix "$T/nosetsid" setsid
check "linux: fixture PATH has no setsid" '! PATH="$T/nosetsid" command -v setsid >/dev/null'
(export PATH="$T/nosetsid"; bhook desktop/b4.ts); bwait; w=$?
check "linux: no setsid falls back to nohup" '[ $w = 0 ] && grep -qxF "$FALLBACK" "$LOG" && ! grep -q "^systemd-run" "$STUB_LOG" && done_line'

/bin/rm -f "$STUB_LOG.launchfail"
(export STUB_SYSTEMD_RUN_FAIL=launch; bhook desktop/b5.ts)
i=0; while [ ! -e "$STUB_LOG.launchfail" ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
sleep 1
check "linux: a failed scope launch builds nothing and is logged" '[ -e "$STUB_LOG.launchfail" ] && grep -qxF "stub systemd-run: launch failed" "$LOG" && ! grep -q "bun run tauri:build" "$STUB_LOG" && ! grep -q "desktop: \(done\|FAILED\) " "$LOG" && [ "$(cat $T/rc)" = 0 ]'

(export STUB_UNAME=Darwin; unset EFK_HOOK_FOREGROUND; change_and_hook desktop/b6.ts)
i=0; while [ "$(installed)" != "$(head_sha)" ] && [ $i -lt 100 ]; do sleep 0.2; i=$((i + 1)); done
i=0; while [ -e "$G/efk-desktop.lock" ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
check "darwin: no systemd-run" '[ "$(installed)" = "$(head_sha)" ] && ! grep -q "systemd-run" "$STUB_LOG"'

# a PATH without dpkg-deb
mkfix "$T/nodpkg" dpkg-deb
check "linux: fixture PATH has no dpkg-deb" '! PATH="$T/nodpkg" command -v dpkg-deb >/dev/null'
(export PATH="$T/nodpkg"; lx change_and_hook desktop/b7.ts)
check "linux: missing dpkg-deb skips" '[ "$(cat $T/rc)" = 0 ] && grep -qxF "[efk hook] desktop: skipped (dpkg-deb not found)" "$T/out" && [ ! -s "$STUB_LOG" ]'

# a foreign or dangling efk-desktop symlink is kept
/bin/rm -rf "$H/.local/share/applications" "$H/.local/bin/efk-desktop"
mkdir -p "$H/.local/bin"; echo "someone else's launcher" >"$T/other"
sym_ok=1
for kind in foreign dangling; do
	/bin/rm -f "$H/.local/bin/efk-desktop"
	if [ $kind = foreign ]; then tgt=$T/other; else tgt=$T/does-not-exist; fi
	ln -s "$tgt" "$H/.local/bin/efk-desktop"
	lhook "desktop/b8-$kind.ts"
	[ "$(readlink "$H/.local/bin/efk-desktop")" = "$tgt" ] && grep -qxF "[efk hook] desktop: kept $H/.local/bin/efk-desktop (not written by this hook)" "$LOG" && grep -q payload-efk "$STUB_LOG" && done_line || sym_ok=0
done
check "linux: a foreign or dangling efk-desktop symlink is kept" '[ $sym_ok = 1 ]'

git checkout -q -b feature; : >"$STUB_LOG"; : >"$T/out"
sh scripts/hooks/post-merge.sh >"$T/out" 2>&1; rc=$?
check "non-main branch no-op" '[ $rc = 0 ] && [ ! -s "$T/out" ] && [ ! -s "$STUB_LOG" ]'
git checkout -q main

# install.sh: legacy [efk hook] hook is replaced; foreign hook refused without --force
printf '#!/bin/sh\necho "[efk hook] old"\n' >"$G/hooks/post-merge"
sh "$here/install.sh" >/dev/null 2>&1
check "install.sh replaces legacy [efk hook] hook" 'grep -q efk-hook-wrapper "$G/hooks/post-merge" && grep -q efk-hook-wrapper "$G/hooks/post-rewrite"'
printf '#!/bin/sh\necho mine\n' >"$G/hooks/post-merge"
sh "$here/install.sh" >/dev/null 2>&1; rc=$?
check "install.sh refuses foreign hook" '[ $rc != 0 ] && grep -q mine "$G/hooks/post-merge"'
sh "$here/install.sh" --force >/dev/null 2>&1
check "install.sh --force overwrites" 'grep -q efk-hook-wrapper "$G/hooks/post-merge"'

[ $fails -eq 0 ] && echo "PASS" || { echo "$fails FAILED"; cat "$LOG"; exit 1; }
