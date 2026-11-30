#!/bin/sh
# Regression test: the shell harnesses that run git (scripts/hooks/post-merge_test.sh,
# scripts/e2e-fresh.sh, scripts/soak.sh) must not act on a repository named by an inherited
# GIT_DIR or GIT_INDEX_FILE. Git exports both to the hooks of a commit made in a linked worktree,
# so `make test` / `make e2e` started from such a hook would otherwise commit, branch and write
# config into that repository. Each script runs once per variable against a fresh victim
# repository (one empty commit, no remote); the victim's refs, HEAD, local config, worktree list
# and index must be unchanged afterwards. Needs dist/efk (or EFK_BIN): `make e2e` builds it first.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
EFK=${EFK_BIN:-$ROOT/dist/efk}
[ -x "$EFK" ] || { echo "gitenv_test: $EFK missing; run make build first" >&2; exit 2; }
fails=0
T=$(mktemp -d "${TMPDIR:-/tmp}/efk-gitenv-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fails=$((fails + 1)); }

# vgit: git on the victim only, whatever GIT_* the caller exported, with no user/system config and
# a fixed identity, so the victim is the same on every host.
vgit() (
	d=$1
	shift
	unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_NAMESPACE GIT_CEILING_DIRECTORIES
	GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \
		exec git -C "$d" "$@" 2>&1
)
# state: what a stray git command changes. Every command only reads (git status would refresh the index).
state() {
	echo '$ git for-each-ref' && vgit "$1" for-each-ref '--format=%(objectname) %(refname)'
	echo '$ git rev-parse HEAD' && vgit "$1" rev-parse --symbolic-full-name HEAD
	echo '$ git config --local --list' && vgit "$1" config --local --list
	echo '$ git worktree list' && vgit "$1" worktree list --porcelain
	echo '$ git ls-files --stage' && vgit "$1" ls-files --stage
}

# run_case <name> <VAR> <value-suffix> <marker-check> <cmd...>: fresh victim, run cmd with VAR set
# to <victim>/<value-suffix>, compare. HOME, TMPDIR and cwd are throwaway; GIT_CEILING_DIRECTORIES
# stops a git command of the script finding any repository from its cwd, so it reaches one only
# through the inherited variable.
n=0
run_case() {
	name=$1 var=$2 suffix=$3 marker=$4
	shift 4
	n=$((n + 1))
	c=$T/c$n
	mkdir -p "$c/victim" "$c/home" "$c/tmp" "$c/cwd/x"
	v=$c/victim
	vgit "$v" init -q -b main >/dev/null || { bad "$name: victim git init"; return; }
	vgit "$v" commit -q --allow-empty -m v >/dev/null || { bad "$name: victim commit"; return; }
	before=$(state "$v")
	(cd "$c/cwd/x" && env -u XDG_CONFIG_HOME -u XDG_DATA_HOME HOME="$c/home" TMPDIR="$c/tmp" \
		GIT_CEILING_DIRECTORIES="$c/cwd" "$var=$v/$suffix" "$@") >"$c/out" 2>&1
	rc=$?
	after=$(state "$v")
	if [ "$before" != "$after" ]; then
		bad "$name with $var=<victim>/$suffix leaves the victim repository unchanged (rc $rc)"
		printf '%s\n' "$before" >"$c/before"
		printf '%s\n' "$after" >"$c/after"
		diff -u "$c/before" "$c/after" | sed 's/^/    /'
		echo "    --- last lines of $name output:"
		tail -5 "$c/out" | sed 's/^/    /'
		return
	fi
	if ! (RC=$rc OUT=$c/out; eval "$marker"); then
		bad "$name with $var=<victim>/$suffix: victim unchanged, but the script did not run to completion (rc $rc), so this proves nothing"
		tail -20 "$c/out" | sed 's/^/    /'
		return
	fi
	ok "$name with $var=<victim>/$suffix leaves the victim repository unchanged"
}

mkdir -p "$T/harness"
for h in pi hermes; do printf '#!/bin/sh\nexit 0\n' >"$T/harness/$h" && chmod +x "$T/harness/$h"; done
for var in GIT_DIR GIT_INDEX_FILE; do
	case $var in GIT_DIR) suffix=.git ;; *) suffix=.git/index ;; esac
	run_case post-merge_test.sh "$var" "$suffix" '[ "$RC" = 0 ] && grep -qx PASS "$OUT"' sh "$ROOT/scripts/hooks/post-merge_test.sh"
	run_case e2e-fresh.sh "$var" "$suffix" '[ "$RC" = 0 ] && grep -q "^e2e-fresh: OK" "$OUT"' env EFK_BIN="$EFK" "$ROOT/scripts/e2e-fresh.sh"
	# soak.sh with 0 minutes runs every git step, starts the daemon, writes the CSV header and stops
	# (its summary line then exits 1 on an unset REL); the header proves it got past the git setup.
	# With no harness on PATH, efk init compiles roles without a model and soak's efk apply refuses
	# (CONFIG_CHECKER_NOT_INDEPENDENT), so fake ones stand in, as in e2e-fresh.sh; at 0 minutes the
	# daemon never starts a worker.
	CSV=$T/soak-$var.csv
	run_case soak.sh "$var" "$suffix" '[ "$(head -1 "$CSV" 2>/dev/null)" = elapsed_s,rss_kb,tasks_released ]' env EFK_BIN="$EFK" PATH="$T/harness:$PATH" "$ROOT/scripts/soak.sh" 0 "$CSV"
done

[ "$fails" -eq 0 ] && echo PASS || { echo "FAIL ($fails)"; exit 1; }
