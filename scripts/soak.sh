#!/usr/bin/env bash
# Soak the daemon: fixture repo, fake worker + fake gh, a task queued every few seconds, daemon in
# loop mode (--interval 1s). Samples daemon RSS every 5 s to CSV; fails if max RSS >= 40 MB.
# Usage: scripts/soak.sh [minutes=5] [out.csv]
set -euo pipefail
# Git exports GIT_DIR and GIT_INDEX_FILE to hooks (linked worktrees); drop them so every git below acts on
# the temp repos, never on the repository that started this script (scripts/gitenv_test.sh).
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_NAMESPACE
MIN=${1:-5}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CSV=${2:-$ROOT/dist/soak.csv}
EFK=${EFK_BIN:-$ROOT/dist/efk}
[ -x "$EFK" ] || (cd "$ROOT" && CGO_ENABLED=0 go build -o dist/efk ./cmd/efk)
export EFK_BIN=$EFK
W=$(mktemp -d "${TMPDIR:-/tmp}/efk-soak.XXXXXX")
DPID=
trap '[ -n "$DPID" ] && kill "$DPID" 2>/dev/null; rm -rf "$W"' EXIT
export GIT_AUTHOR_NAME=soak GIT_AUTHOR_EMAIL=soak@example.com GIT_COMMITTER_NAME=soak GIT_COMMITTER_EMAIL=soak@example.com
unset GH_TOKEN GITHUB_TOKEN EFK_WORKER_TOKEN EFK_DIR || true
mkdir -p "$W/bin"
cat > "$W/bin/gh" <<'GH'
#!/bin/sh
case "$1 $2" in
  "pr create") echo "https://github.com/acme/widget/pull/1" ;;
  "pr view") echo '{"baseRefName":"main","state":"OPEN","statusCheckRollup":[]}' ;;
esac
exit 0
GH
cat > "$W/bin/fake-worker" <<'FW'
#!/bin/sh
date +%s%N > "w-$$.txt" && git add -A && git commit -qm work
printf '{"summary":"soak"}' > "$1/result.json"
FW
chmod +x "$W/bin/gh" "$W/bin/fake-worker"
export PATH="$W/bin:$PATH"
unset CLAUDECODE HERMES_HOME PI_MODEL PI_CODING_AGENT AI_AGENT || true
git init -q --bare "$W/remote.git"
git init -q -b main "$W/repo" && cd "$W/repo"
git remote add origin "$W/remote.git"
git commit -q --allow-empty -m init && git push -q origin main
git config "url.$W/remote.git.insteadOf" git@github.com:acme/widget.git
git remote set-url origin git@github.com:acme/widget.git
"$ROOT/scripts/interview-defaults.sh" "$EFK" "$W/iv.json"
"$EFK" init --mode code --test true >/dev/null
python3 - <<'PY'
p=".factory/efk.yaml"; s=open(p).read()
s=s.replace("    harness: claude-code\n    model: claude-sonnet-4-5\n", '    command: "fake-worker {run_dir}"\n').replace("tier: REVIEWED","tier: AUTO")
open(p,"w").write(s)
PY
TOKEN=$("$EFK" pending | python3 -c 'import json,sys;print([json.loads(l)["token"] for l in sys.stdin if json.loads(l).get("id")=="config"][0])')
python3 "$ROOT/scripts/efk-tty.py" apply --confirm "$TOKEN" >/dev/null
"$EFK" daemon --interval 1s > "$W/daemon.log" 2>&1 &
DPID=$!
echo "elapsed_s,rss_kb,tasks_released" > "$CSV"
END=$(( $(date +%s) + MIN * 60 )); START=$(date +%s); n=0; MAX=0
while [ "$(date +%s)" -lt "$END" ]; do
  n=$((n+1)); "$EFK" task add "t$n" "soak task $n" >/dev/null
  sleep 5
  kill -0 "$DPID" || { echo "daemon died"; cat "$W/daemon.log"; exit 1; }
  RSS=$(ps -o rss= -p "$DPID" | tr -d ' ')
  REL=$("$EFK" board | python3 -c 'import json,sys;print(sum(1 for t in json.load(sys.stdin)["tasks"].values() if t["status"]=="released"))')
  [ "$RSS" -gt "$MAX" ] && MAX=$RSS
  echo "$(( $(date +%s) - START )),$RSS,$REL" >> "$CSV"
done
echo "soak: ${MIN}m, tasks=$n released=$REL max_rss_kb=$MAX csv=$CSV"
[ "$MAX" -lt 40960 ] || { echo "FAIL: max RSS ${MAX} KB >= 40 MB"; exit 1; }
