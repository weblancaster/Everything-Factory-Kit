#!/bin/sh
# Tracked EFK post-merge / post-rewrite hook. Installed by scripts/hooks/install.sh.
# 1. On main: rebuild the efk CLI and install it (same as the old hook).
# 2. macOS: if desktop-relevant paths changed, rebuild + install EFK.app in the background.
# 3. Linux: on every update of main, build the .deb in the background, extract it without sudo
#    into ${EFK_DESKTOP_INSTALL_DIR:-$HOME/.local/lib}/efk-desktop, write the menu entry
#    ${XDG_DATA_HOME:-$HOME/.local/share}/applications/EFK.desktop and the link
#    ~/.local/bin/efk-desktop (neither replaces a file this hook did not write), then run the
#    installed efk: install-self --to ~/.efk/bin --skills none --restart-daemons. Each Linux build
#    of a sha ends with one log line: "desktop: done <sha>" or "desktop: FAILED <sha> (<step>)",
#    <step> being build, bundle, install or sync. Nothing here runs sudo.
#    The Linux background build runs in its own systemd user scope and session (systemd-run, setsid),
#    so restarting a daemon or killing this hook's process group does not stop it.
# Never fails the git operation: every path exits 0.
#
# Env:
#   EFK_HOOK_SKIP_DESKTOP=1   skip the desktop step
#   EFK_DESKTOP_INSTALL_DIR   macOS: where EFK.app is installed (default /Applications)
#                             Linux: parent of efk-desktop/ (default $HOME/.local/lib); it and
#                             $HOME must be absolute and use only [A-Za-z0-9_@%+=:,./-]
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

install_linux_app() { # $1 = built .deb; extracts it to <parent>/efk-desktop; returns non-zero on failure
	deb=$1
	parent=${EFK_DESKTOP_INSTALL_DIR:-$HOME/.local/lib}
	dir=$parent/efk-desktop new=$parent/.efk-desktop.new old=$parent/.efk-desktop.old
	mkdir -p "$parent" || { log "desktop: cannot create $parent"; return 1; }
	if [ ! -e "$dir" ] && [ -e "$old" ]; then
		log "desktop: restoring interrupted swap ($old -> $dir)"
		mv "$old" "$dir" || { log "desktop: restoring the interrupted swap failed ($old -> $dir)"; return 1; }
	fi
	rm -rf "$new" "$old" || { log "desktop: cannot clear stale $new and $old"; return 1; }
	mkdir -p "$new" || { log "desktop: cannot create $new"; return 1; }
	if ! dpkg-deb -x "$deb" "$new"; then rm -rf "$new"; log "desktop: extracting $deb to $new failed"; return 1; fi
	if [ ! -x "$new/usr/bin/efk-desktop" ] || [ ! -x "$new/usr/bin/efk" ]; then
		rm -rf "$new"; log "desktop: $deb has no executable usr/bin/efk-desktop and usr/bin/efk (extracted to $new)"; return 1
	fi
	if [ -e "$dir" ]; then
		if ! mv "$dir" "$old"; then rm -rf "$new"; log "desktop: backup mv to $old failed; previous app left at $dir"; return 1; fi
	fi
	if ! mv "$new" "$dir"; then
		log "desktop: final mv to $dir failed"
		if [ -e "$old" ] && ! mv "$old" "$dir"; then
			rm -rf "$new"
			log "desktop: could not restore $old; the previous app is at $old"
			return 1
		fi
		rm -rf "$new"
		return 1
	fi
	rm -rf "$old" || log "desktop: could not remove $old"
	return 0
}

write_linux_entry() { # $1 = install dir, $2 = EFK.desktop path; temp file in the same dir, then mv
	d=$1 entry=$2
	apps=$(dirname "$entry")
	mkdir -p "$apps" || return 1
	tmp=$(mktemp "$apps/.EFK.desktop.XXXXXX") || return 1
	if sed -e "s|^Exec=.*|Exec=\"$d/usr/bin/efk-desktop\"|" \
		-e "s|^Icon=.*|Icon=$d/usr/share/icons/hicolor/128x128/apps/efk-desktop.png|" \
		"$d/usr/share/applications/EFK.desktop" >"$tmp" \
		&& { [ -z "$(tail -c1 "$tmp")" ] || echo >>"$tmp"; } \
		&& echo "X-EFK-Managed=post-merge-hook" >>"$tmp" \
		&& chmod 644 "$tmp" && mv "$tmp" "$entry"; then
		return 0
	fi
	rm -f "$tmp"
	return 1
}

install_linux_launchers() { # $1 = install dir; best-effort, never stops the run
	d=$1
	entry=${XDG_DATA_HOME:-$HOME/.local/share}/applications/EFK.desktop
	if { [ -e "$entry" ] || [ -L "$entry" ]; } && ! grep -qx 'X-EFK-Managed=post-merge-hook' "$entry" 2>/dev/null; then
		log "desktop: kept $entry (not written by this hook)"
	elif ! write_linux_entry "$d" "$entry"; then
		log "desktop: could not write $entry"
	fi
	lnk=$HOME/.local/bin/efk-desktop
	if [ -L "$lnk" ] && [ "$(readlink "$lnk")" = "$d/usr/bin/efk-desktop" ]; then
		:
	elif [ -e "$lnk" ] || [ -L "$lnk" ]; then
		log "desktop: kept $lnk (not written by this hook)"
	elif ! { mkdir -p "$HOME/.local/bin" && ln -s "$d/usr/bin/efk-desktop" "$lnk"; }; then
		log "desktop: could not write $lnk"
	fi
}

linux_steps() { # $1 = sha; sets lstep to the step that is running
	sha=$1
	lstep=build
	wt=$gitdir/efk-desktop-build
	if [ -d "$wt" ]; then
		git -C "$wt" checkout -q --detach --force "$sha" || return 1
		git -C "$wt" clean -q -fdx -e node_modules -e target || return 1
	else
		git worktree prune
		git worktree add -q --detach "$wt" "$sha" || return 1
	fi
	num=$(git rev-list --count "$sha") || return 1
	debdir=$wt/desktop/src-tauri/target/release/bundle/deb
	rm -rf "$debdir" || { log "desktop: cannot remove $debdir"; return 1; }
	(
		cd "$wt" || exit 1
		GOOS= GOARCH= go build -o "dist/efk-$(go env GOOS)-$(go env GOARCH)" ./cmd/efk || exit 1
		cd desktop || exit 1
		bun install --frozen-lockfile || exit 1
		EFK_BUILD_SHA=$sha EFK_BUILD_NUM=$num bun run tauri:build --bundles deb || exit 1
	) || { log "desktop build FAILED for $sha"; return 1; }
	lstep=bundle
	set -- "$debdir"/*.deb
	[ -e "$1" ] || set --
	if [ $# -ne 1 ]; then log "desktop: expected one .deb, found $#"; return 1; fi
	deb=$1
	lstep=install
	install_linux_app "$deb" || return 1
	d=${EFK_DESKTOP_INSTALL_DIR:-$HOME/.local/lib}/efk-desktop
	install_linux_launchers "$d"
	log "desktop: installed EFK build $num ($sha) to $d"
	if pgrep -x efk-desktop >/dev/null 2>&1; then log "desktop: EFK is running; restart EFK to use build $sha"; fi
	lstep=sync
	if ! "$d/usr/bin/efk" install-self --to "$HOME/.efk/bin" --skills none --restart-daemons 2>&1; then
		log "desktop: efk sync FAILED; run $d/usr/bin/efk install-self --to $HOME/.efk/bin --skills none --restart-daemons"
		return 1
	fi
	log "desktop: ~/.efk/bin/efk synced to $sha"
	if [ "$(dpkg-query -W -f='${Status}' efk 2>/dev/null)" = "install ok installed" ]; then
		log "desktop: the system package efk (/usr/bin/efk-desktop) is still installed; launching it copies its own efk into ~/.efk/bin whenever the two differ, which can put an older efk back; remove it once with: sudo apt remove efk"
	fi
	return 0
}

build_sha_linux() { # $1 = sha; builds the .deb, installs it, syncs ~/.efk/bin/efk; writes the one terminal line
	if linux_steps "$1"; then
		log "desktop: done $1"
		return 0
	fi
	log "desktop: FAILED $1 ($lstep)"
	return 1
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
		if [ "$(uname -s)" = Linux ]; then build_sha_linux "$want"; else build_sha "$want"; fi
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
os=$(uname -s)
case $os in
Darwin) tools="go bun cargo" ;;
Linux) tools="go bun cargo dpkg-deb" ;;
*) log "desktop: skipped (no desktop install for $os)"; exit 0 ;;
esac
for tool in $tools; do
	command -v "$tool" >/dev/null 2>&1 || { log "desktop: skipped ($tool not found)"; exit 0; }
done
if [ "$os" = Linux ]; then
	for p in "${EFK_DESKTOP_INSTALL_DIR:-$HOME/.local/lib}" "$HOME"; do
		case $p in
		/*) case ${p#/} in *[!A-Za-z0-9_@%+=:,./-]*) log "desktop: skipped (unsupported install path: $p)"; exit 0 ;; esac ;;
		*) log "desktop: skipped (unsupported install path: $p)"; exit 0 ;;
		esac
	done
elif git rev-parse -q --verify ORIG_HEAD >/dev/null; then
	changed=$(git diff --name-only ORIG_HEAD HEAD -- desktop/ design/ cmd/ internal/ SKILLS/ go.mod go.sum Makefile scripts/hooks/)
	[ -n "$changed" ] || { log "desktop: no desktop-relevant changes; skipped"; exit 0; }
fi
sha=$(git rev-parse HEAD) || exit 0
logf=$(cd "$(git rev-parse --git-common-dir)" && pwd)/efk-hook-desktop.log
self=$(git rev-parse --show-toplevel)/scripts/hooks/post-merge.sh
if [ "$EFK_HOOK_FOREGROUND" = "1" ]; then
	sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1
else
	if [ "$os" = Linux ]; then
		if command -v setsid >/dev/null 2>&1 && systemd-run --user --scope --quiet --collect true >/dev/null 2>&1; then
			nohup setsid systemd-run --user --scope --quiet --collect sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1 </dev/null &
		else
			echo "[efk hook] desktop: no systemd user scope or setsid; the build shares this process's cgroup and process group" >>"$logf"
			nohup sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1 </dev/null &
		fi
	else
		nohup sh "$self" --desktop-worker "$sha" >>"$logf" 2>&1 </dev/null &
	fi
	log "desktop: rebuilding in background; log: $logf"
fi
exit 0
