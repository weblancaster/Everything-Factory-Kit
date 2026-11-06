#!/usr/bin/env bash
# Run a worker command inside a throwaway git worktree, then remove it on any exit.
# Usage: worktree.sh <build|review> <root> <run_dir> <artifacts_dir> -- <cmd...>
# build  -> new branch efk/run-$EFK_RUN_ID off origin/main
# review -> detached checkout of origin/<branch>, branch read from <artifacts_dir>/pr.json
set -uo pipefail
if [ "$#" -lt 6 ] || [ "$5" != "--" ]; then
  echo "usage: worktree.sh <build|review> <root> <run_dir> <artifacts_dir> -- <cmd...>" >&2
  exit 2
fi
mode="$1"; root="$2"; artifacts="$4"
shift 5
: "${EFK_RUN_ID:?EFK_RUN_ID is required}"
wt="$root/.worktrees/$EFK_RUN_ID"

git -C "$root" fetch -q || { echo "worktree.sh: git fetch failed" >&2; exit 1; }
case "$mode" in
  build)
    git -C "$root" branch -D "efk/run-$EFK_RUN_ID" >/dev/null 2>&1 || true
    git -C "$root" worktree add -q "$wt" -b "efk/run-$EFK_RUN_ID" origin/main || exit 1 ;;
  review)
    branch="$(bun -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text());if(typeof j.branch!=="string"||!j.branch)process.exit(1);console.log(j.branch)' "$artifacts/pr.json")" \
      || { echo "worktree.sh: no branch in $artifacts/pr.json" >&2; exit 1; }
    git -C "$root" worktree add -q --detach "$wt" "origin/$branch" || exit 1 ;;
  *) echo "worktree.sh: unknown mode '$mode'" >&2; exit 2 ;;
esac
trap 'cd /; [ -n "${child_pid:-}" ] && kill -TERM "$child_pid" 2>/dev/null || true; git -C "$root" worktree remove --force "$wt" >/dev/null 2>&1' EXIT INT TERM

cd "$wt" || exit 1
"$@" &
child_pid=$!
wait "$child_pid"
