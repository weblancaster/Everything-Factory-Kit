#!/bin/sh
# Tests for scripts/hooks/post-merge.sh using a temp repo, stub go/bun/cargo/mv and a temp install dir.
set -u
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
if [ "$1" = env ]; then [ "$2" = GOOS ] && echo darwin || echo arm64; exit 0; fi
while [ $# -gt 0 ]; do [ "$1" = -o ] && { mkdir -p "$(dirname "$2")"; : >"$2"; }; shift; done
exit 0
S
cat >"$T/bin/bun" <<'S'
#!/bin/sh
echo "bun $*" >>"$STUB_LOG"
if [ "$1 $2" = "run tauri:build" ]; then
	echo "SHA=$EFK_BUILD_SHA NUM=$EFK_BUILD_NUM" >>"$STUB_LOG"
	[ -n "${STUB_BUILD_SLEEP:-}" ] && sleep "$STUB_BUILD_SLEEP"
	b=src-tauri/target/release/bundle/macos/EFK.app/Contents
	mkdir -p "$b" && echo "$EFK_BUILD_SHA" >"$b/sha"
fi
exit 0
S
printf '#!/bin/sh\nexit 0\n' >"$T/bin/cargo"
# mv stub: fail when destination matches $STUB_MV_FAIL (basename)
cat >"$T/bin/mv" <<'S'
#!/bin/sh
for last; do :; done
# fails only once per test (marker file) so recovery mvs can succeed
if [ -n "${STUB_MV_FAIL:-}" ] && [ "$(basename "$last")" = "$STUB_MV_FAIL" ] && mkdir "$STUB_LOG.mvfail.$STUB_MV_FAIL" 2>/dev/null; then echo "stub mv fail $last" >&2; exit 1; fi
exec /bin/mv "$@"
S
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" STUB_LOG="$T/stub.log" EFK_DESKTOP_INSTALL_DIR="$T/apps" EFK_HOOK_FOREGROUND=1
unset EFK_HOOK_SKIP_DESKTOP STUB_MV_FAIL STUB_BUILD_SLEEP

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
