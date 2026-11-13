#!/usr/bin/env bash
# Run a worker command inside a throwaway git worktree, then remove it on any exit.
# Usage: worktree.sh <build|review> <root> <run_dir> <artifacts_dir> -- <cmd...>
# build  -> branch efk/run-$EFK_RUN_ID off origin/main, or the named continue branch at origin/<continue branch> when available
# review -> detached checkout of origin/<branch>, branch read from <artifacts_dir>/pr.json
# setup is serialized by a mkdir lock at <root>/.worktrees/.git.lock
set -uo pipefail
if [ "$#" -lt 6 ] || [ "$5" != "--" ]; then
  echo "usage: worktree.sh <build|review> <root> <run_dir> <artifacts_dir> -- <cmd...>" >&2
  exit 2
fi
mode="$1"; root="$2"; run_dir="$3"; artifacts="$4"
shift 5
: "${EFK_RUN_ID:?EFK_RUN_ID is required}"
wt="$root/.worktrees/$EFK_RUN_ID"
lock_parent="$root/.worktrees"
lock_dir="$lock_parent/.git.lock"
lock_pid_file="$lock_dir/pid"
lock_held=0

release_lock() {
  if [ "$lock_held" -eq 1 ]; then
    rm -f "$lock_pid_file" >/dev/null 2>&1 || true
    rmdir "$lock_dir" >/dev/null 2>&1 || true
    lock_held=0
  fi
}

cleanup() {
  release_lock
  cd /
  [ -n "${child_pid:-}" ] && kill -TERM "$child_pid" 2>/dev/null || true
  git -C "$root" worktree remove --force "$wt" >/dev/null 2>&1 || true
}

lock_mtime_epoch() {
  local value=""

  value="$(stat -c %Y "$lock_dir" 2>/dev/null || true)"
  if [[ "$value" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$value"
    return 0
  fi

  value="$(stat -f %m "$lock_dir" 2>/dev/null || true)"
  if [[ "$value" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$value"
    return 0
  fi

  return 1
}

acquire_lock() {
  mkdir -p "$lock_parent" || { echo "worktree.sh: failed to create $lock_parent" >&2; return 1; }

  local attempts=0
  local max_attempts=240
  while true; do
    if mkdir "$lock_dir" 2>/dev/null; then
      local tmp_pid_file="$lock_dir/pid.tmp.$$"
      if ! printf '%s\n' "$$" > "$tmp_pid_file" || ! mv "$tmp_pid_file" "$lock_pid_file"; then
        rm -f "$tmp_pid_file" >/dev/null 2>&1 || true
        rmdir "$lock_dir" >/dev/null 2>&1 || true
        echo "worktree.sh: failed to write lock pid at $lock_pid_file" >&2
        return 1
      fi
      lock_held=1
      return 0
    fi

    local holder=""
    if [ -f "$lock_pid_file" ]; then
      holder="$(tr -cd '0-9' < "$lock_pid_file" 2>/dev/null || true)"
    fi

    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      rm -f "$lock_pid_file" >/dev/null 2>&1 || true
      rmdir "$lock_dir" >/dev/null 2>&1 || true
      continue
    fi

    if [ -z "$holder" ]; then
      local lock_mtime=""
      lock_mtime="$(lock_mtime_epoch || true)"
      if [ -n "$lock_mtime" ]; then
        local now
        now="$(date +%s)"
        local age=$((now - lock_mtime))
        if [ "$age" -ge 10 ]; then
          rm -f "$lock_pid_file" >/dev/null 2>&1 || true
          rmdir "$lock_dir" >/dev/null 2>&1 || true
          continue
        fi
      fi
    fi

    attempts=$((attempts + 1))
    if [ "$attempts" -ge "$max_attempts" ]; then
      echo "worktree.sh: timed out waiting for git setup lock at $lock_dir after 120s" >&2
      return 1
    fi
    sleep 0.5
  done
}

trap cleanup EXIT INT TERM
acquire_lock || exit 1

git -C "$root" fetch -q || { echo "worktree.sh: git fetch failed" >&2; exit 1; }
case "$mode" in
  build)
    git -C "$root" worktree prune >/dev/null 2>&1 || true

    base_ref="origin/main"
    work_branch="efk/run-$EFK_RUN_ID"
    continue_file="$run_dir/continue.json"
    continue_branch=""
    if [ -f "$continue_file" ]; then
      continue_branch="$(bun -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text());if(typeof j.branch==="string"){const b=j.branch.trim();if(b&&b!=="main")console.log(b)}' "$continue_file" 2>/dev/null || true)"
      if [ -n "$continue_branch" ] && git -C "$root" show-ref --verify --quiet "refs/remotes/origin/$continue_branch"; then
        base_ref="origin/$continue_branch"
        work_branch="$continue_branch"

        checked_out_paths="$(git -C "$root" worktree list --porcelain | awk -v ref="refs/heads/$continue_branch" '
          /^worktree / { wt=$2 }
          /^branch / { if ($2 == ref) print wt }
        ')"
        if [ -n "$checked_out_paths" ]; then
          while IFS= read -r path; do
            [ -z "$path" ] && continue
            if [ "$path" = "$root" ]; then
              work_branch="efk/run-$EFK_RUN_ID"
              echo "worktree.sh: continue branch $continue_branch checked out in main checkout; using $work_branch" >&2
              break
            fi
            case "$path" in
              "$root/.worktrees"/*)
                git -C "$root" worktree remove --force "$path" >/dev/null 2>&1 || true
                ;;
            esac
          done <<EOF
$checked_out_paths
EOF
        fi
      fi
    fi

    if [ "$work_branch" = "$continue_branch" ] && [ -n "$continue_branch" ]; then
      echo "worktree.sh: build base $base_ref (continue)" >&2
    else
      echo "worktree.sh: build base $base_ref" >&2
      git -C "$root" branch -D "efk/run-$EFK_RUN_ID" >/dev/null 2>&1 || true
    fi

    git -C "$root" worktree add -q "$wt" -B "$work_branch" "$base_ref" || exit 1 ;;
  review)
    branch="$(bun -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text());if(typeof j.branch!=="string"||!j.branch)process.exit(1);console.log(j.branch)' "$artifacts/pr.json")" \
      || { echo "worktree.sh: no branch in $artifacts/pr.json" >&2; exit 1; }
    git -C "$root" worktree add -q --detach "$wt" "origin/$branch" || exit 1 ;;
  *) echo "worktree.sh: unknown mode '$mode'" >&2; exit 2 ;;
esac

release_lock
cd "$wt" || exit 1
"$@" &
child_pid=$!
wait "$child_pid"
