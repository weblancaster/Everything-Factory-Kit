#!/bin/sh
# Tracked EFK post-merge / post-rewrite hook. Installed by scripts/hooks/install.sh.
# 1. On main: rebuild the efk CLI and install it (same as the old hook).
# 2. If desktop-relevant paths changed: rebuild + install EFK.app in the background.
# Never fails the git operation: every path exits 0.
#
# Env:
#   EFK_HOOK_SKIP_DESKTOP=1   skip the desktop step
#   EFK_DESKTOP_INSTALL_DIR   where EFK.app is installed (default /Applications)
#   EFK_HOOK_FOREGROUND=1     run the desktop worker synchronously (tests)

log() { echo "[efk hook] $*"; }

# ---------------- desktop worker (background child) ----------------
# Usage: post-merge.sh --desktop-worker <sha>   (run from the repo root)

install_app() { # $1 = built EFK.app bundle; prints progress; returns non-zero on failure
	src=$1
	dir=${EFK_DESKTOP_INSTALL_DIR:-/Applications}
	app=$dir/EFK.app new=$dir/.EFK.app.new old=$dir/.EFK.app.old
	mkdir -p "$dir" || { log "install: cannot create $dir"; return 1; }
	if [ ! -e "$app" ] && [ -e "$old" ]; then
		log "install: restoring interrupted swap ($old -> $app)"
		mv "$old" "$app" || { log "install: restore failed"; return 1; }
	fi
	rm -rf "$new" "$old" || { log "install: cannot clear stale temp bundles"; return 1; }
	if ! cp -R "$src" "$new"; then rm -rf "$new"; log "install: copy failed"; return 1; fi
	if [ -e "$app" ]; then
		if ! mv "$app" "$old"; then rm -rf "$new"; log "install: backup mv failed; old app left in place"; return 1; fi
	fi
	if ! mv "$new" "$app"; then
		log "install: final mv failed; restoring old app"
		[ -e "$old" ] && mv "$old" "$app"
		rm -rf "$new"
		return 1
	fi
	rm -rf "$old"
	return 0
}

build_sha() { # $1 = sha; builds in a detached worktree and installs
	sha=$1
	wt=$gitdir/efk-desktop-build
	if [ -d "$wt" ]; then
		git -C "$wt" checkout -q --detach --force "$sha" || return 1
		git -C "$wt" clean -q -fdx -e node_modules -e target || return 1
	else
		git worktree prune
		git worktree add -q --detach "$wt" "$sha" || return 1
	fi
	num=$(git rev-list --count "$sha") || return 1
	(
		cd "$wt" || exit 1
		GOOS= GOARCH= go build -o "dist/efk-$(go env GOOS)-$(go env GOARCH)" ./cmd/efk || exit 1
		cd desktop || exit 1
		bun install --frozen-lockfile || exit 1
		EFK_BUILD_SHA=$sha EFK_BUILD_NUM=$num bun run tauri:build || exit 1
	) || { log "desktop build FAILED for $sha"; return 1; }
	install_app "$wt/desktop/src-tauri/target/release/bundle/macos/EFK.app" || return 1
	log "desktop: installed EFK.app build $num ($sha) to ${EFK_DESKTOP_INSTALL_DIR:-/Applications}"
	if pgrep -x EFK >/dev/null 2>&1; then log "desktop: EFK is running; restart EFK to use build $sha"; fi
	return 0
}

acquire() { # 0 = we hold the lock
	if mkdir "$lock" 2>/dev/null; then echo $$ >"$lock/pid"; return 0; fi
	pid=$(cat "$lock/pid" 2>/dev/null)
	[ -n "$pid" ] || { sleep 1; pid=$(cat "$lock/pid" 2>/dev/null); }
	if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then return 1; fi
	log "desktop: removing stale lock (pid '${pid}')"
	rm -rf "$lock"
	if mkdir "$lock" 2>/dev/null; then echo $$ >"$lock/pid"; return 0; fi
	return 1
}

release() { [ "$(cat "$lock/pid" 2>/dev/null)" = "$$" ] && rm -rf "$lock"; }

desktop_worker() {
	want=$1
	gitdir=$(cd "$(git rev-parse --git-common-dir)" && pwd) || exit 0
	lock=$gitdir/efk-desktop.lock pending=$gitdir/efk-desktop-pending
	while [ -n "$want" ]; do
		if ! acquire; then
			# Holder will pick this up after it releases. Retry once after writing,
			# so a holder that released just before our write is not missed.
			echo "$want" >"$pending"
			acquire || { log "desktop: build in progress; queued $want"; exit 0; }
		fi
		log "desktop: building $want"
		build_sha "$want"
		built=$want want=
		release
		if mv "$pending" "$pending.$$" 2>/dev/null; then
			next=$(cat "$pending.$$"); rm -f "$pending.$$"
			[ "$next" != "$built" ] && want=$next
		fi
	done
	exit 0
}

if [ "$1" = "--desktop-worker" ]; then desktop_worker "$2"; fi

# ---------------- hook entry ----------------
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || exit 0
cd "$(git rev-parse --show-toplevel)" || exit 0
log "main updated; rebuilding efk..."
if make build >/dev/null && ./dist/efk install-self >/dev/null; then log "efk rebuilt and installed to ~/.local/bin/efk ($(git rev-parse --short HEAD))"; else echo "[efk hook] rebuild FAILED; run 'make build && ./dist/efk install-self' manually" >&2; fi

if [ "$EFK_HOOK_SKIP_DESKTOP" = "1" ]; then log "desktop: skipped (EFK_HOOK_SKIP_DESKTOP=1)"; exit 0; fi
for tool in go bun cargo; do
	command -v "$tool" >/dev/null 2>&1 || { log "desktop: skipped ($tool not found)"; exit 0; }
done
if git rev-parse -q --verify ORIG_HEAD >/dev/null; then
	changed=$(git diff --name-only ORIG_HEAD HEAD -- desktop/ design/ cmd/ internal/ SKILLS/ go.mod go.sum Makefile scripts/hooks/)
	[ -n "$changed" ] || { log "desktop: no desktop-relevant changes; skipped"; exit 0; }
fi
sha=$(git rev-parse HEAD) || exit 0
logf=$(cd "$(git rev-parse --git-common-dir)" && pwd)/efk-hook-desktop.log
self=$(git rev-parse --show-toplevel)/scripts/hooks/post-merge.sh
if [ "$EFK_HOOK_FOREGROUND" = "1" ]; then
	sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1
else
	nohup sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1 </dev/null &
	log "desktop: rebuilding in background; log: $logf"
fi
exit 0
