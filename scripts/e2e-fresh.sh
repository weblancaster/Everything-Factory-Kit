#!/usr/bin/env bash
# End-to-end from scratch with the Go binary only: temp fixture repo (+ bare "GitHub" remote) →
# efk init → efk apply (under a pty) → efk plan add → efk daemon --once (fake worker, fake gh) →
# task released, branch pushed, PR opened and merged by EFK effects. No tokens, no network.
set -euo pipefail
# Git exports GIT_DIR and GIT_INDEX_FILE to hooks (linked worktrees); drop them so every git below acts on
# the temp repos, never on the repository that started this script (scripts/gitenv_test.sh).
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_NAMESPACE
ROOT=$(cd "$(dirname "$0")/.." && pwd)
EFK=${EFK_BIN:-$ROOT/dist/efk}
[ -x "$EFK" ] || (cd "$ROOT" && CGO_ENABLED=0 go build -o dist/efk ./cmd/efk)
export EFK_BIN=$EFK
W=$(mktemp -d "${TMPDIR:-/tmp}/efk-e2e.XXXXXX")
trap "[ -n \"${KEEP:-}\" ] || rm -rf \"$W\"" EXIT
export GIT_AUTHOR_NAME=e2e GIT_AUTHOR_EMAIL=e2e@example.com GIT_COMMITTER_NAME=e2e GIT_COMMITTER_EMAIL=e2e@example.com
unset GH_TOKEN GITHUB_TOKEN EFK_WORKER_TOKEN EFK_DIR || true

# Fake gh: auth ok; pr create prints a URL; pr view green on main; pr merge ok. Records argv+env.
mkdir -p "$W/bin"
cat > "$W/bin/gh" <<'GH'
#!/bin/sh
echo "$*" >> "$E2E_GH_LOG"
env | grep -q '^GH_TOKEN=' && { echo "GH_TOKEN leaked" >> "$E2E_GH_LOG"; exit 9; }
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr list") echo "[]" ;;
  "pr create") echo "https://github.com/acme/widget/pull/1" ;;
  "pr view") echo '{"baseRefName":"main","state":"OPEN","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}' ;;
  "pr merge") ;;
esac
exit 0
GH
chmod +x "$W/bin/gh"
# Fake harnesses so init compiles the same roles on any machine (CI has none installed).
for h in pi hermes; do printf '#!/bin/sh\nexit 0\n' > "$W/bin/$h"; chmod +x "$W/bin/$h"; done
export PATH="$W/bin:$PATH" E2E_GH_LOG="$W/gh.log"
# The harness running e2e must not pick the factory's harness (efk init prefers the caller's).
unset CLAUDECODE HERMES_HOME PI_MODEL PI_CODING_AGENT AI_AGENT || true

git init -q --bare "$W/remote.git"
git init -q -b main "$W/repo"
cd "$W/repo"
git remote add origin "$W/remote.git"
printf 'test:\n\ttest -f hello.txt\n' > Makefile
echo '.worktrees/' > .gitignore # a user line identical to one of EFK's: uninstall must keep it
cp .gitignore "$W/gi.before"
git add -A && git commit -qm init && git push -q origin main
# Pretend origin is GitHub for repo detection; pushes still go to the bare repo.
git config "url.$W/remote.git.insteadOf" "git@github.com:acme/widget.git"
git remote set-url origin git@github.com:acme/widget.git

"$ROOT/scripts/interview-defaults.sh" "$EFK" "$W/iv.json"
"$EFK" init --mode code | tee "$W/init.json"
grep -q '"repo":"acme/widget"' "$W/init.json"
# A fake worker instead of a real harness: commit hello.txt on the task branch, write result.json.
cat > "$W/bin/fake-worker" <<'FW'
#!/bin/sh
echo hi > hello.txt && git add hello.txt && git -c user.name=w -c user.email=w@example.com commit -qm hello
printf '{"summary":"hello"}' > "$1/result.json"
FW
chmod +x "$W/bin/fake-worker"
python3 - <<'PY'
p=".factory/efk.yaml"; s=open(p).read()
import re
s=re.sub(r"(  engineer:\n    stage: PRODUCE\n)    harness: .*\n(    model: .*\n)", r'\1    command: "fake-worker {run_dir}"\n', s)
# A command worker has no model, so the compiled reviewer can't prove independence; e2e drops it.
s=re.sub(r"  # VERIFY:.*\n  reviewer:\n(    .*\n)+", "", s)
# e2e exercises the plain plan-add path, so it opts out of plan review by dropping plan_reviewer.
s=re.sub(r"  # PLAN_REVIEW:.*\n  plan_reviewer:\n(    .*\n)+", "", s)
assert "fake-worker" in s and "reviewer" not in s, s
s=s.replace("tier: REVIEWED","tier: AUTO")
open(p,"w").write(s)
PY
TOKEN=$("$EFK" pending | python3 -c 'import json,sys;print([json.loads(l)["token"] for l in sys.stdin if json.loads(l).get("id")=="config"][0])')
python3 "$ROOT/scripts/efk-tty.py" apply --confirm "$TOKEN" >/dev/null
printf '# Hello\n\n## hello: Add hello.txt\nCreate hello.txt.\n' > plan.md
"$EFK" plan add plan.md
for i in 1 2 3; do "$EFK" daemon --once; done
STATUS=$("$EFK" board | python3 -c 'import json,sys;print(json.load(sys.stdin)["tasks"]["plan.hello"]["status"])')
[ "$STATUS" = released ] || { echo "FAIL: task is $STATUS"; cat "$W/gh.log"; exit 1; }
git --git-dir "$W/remote.git" rev-parse --verify -q refs/heads/efk/plan.hello >/dev/null || { echo "FAIL: branch not pushed"; exit 1; }
grep -q '^pr create' "$W/gh.log" && grep -q '^pr merge 1' "$W/gh.log" || { echo "FAIL: gh calls"; cat "$W/gh.log"; exit 1; }
! grep -q leaked "$W/gh.log"
tok=$("$EFK" uninstall | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
"$EFK" uninstall --confirm "$tok" --quote "e2e uninstall" >/dev/null
[ ! -e .factory ] || { echo "FAIL: .factory survived uninstall"; exit 1; }
diff -u "$W/gi.before" .gitignore || { echo "FAIL: .gitignore not restored"; exit 1; }
[ -z "$(git branch --list 'efk/*')" ] || { echo "FAIL: efk/* branches left"; exit 1; }
echo "e2e-fresh: OK (init → apply → plan add → daemon --once → released → uninstall; no tokens)"
