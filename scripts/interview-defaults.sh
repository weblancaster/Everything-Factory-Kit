#!/bin/sh
# Answers EFK's interview with fixed test answers, then declines every efk discover recommendation,
# so `efk init` can run in e2e and soak. Usage: interview-defaults.sh <efk-bin> <tmpfile>
# Discover runs offline (proxy env points at a closed port): catalogue items only, no network.
set -eu
EFK=$1 F=$2
json() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));print($1)" "$F"; }
"$EFK" interview start > "$F"
while :; do
  id=$(json '"" if d.get("done") else d["question"]["id"]')
  if [ -z "$id" ]; then
    # No questions left: record the workflow once, then run each workflow's empty follow-up pass.
    next=$(json 'd.get("next","")')
    case "$next" in
      "efk interview workflow <file>")
        printf 'id: ship-pr\nname: Ship a PR\ntrigger: on request\ndone_when: PR merged\nsteps:\n  - do: write the change\n' |
          "$EFK" interview workflow - > /dev/null ;;
      "efk interview clarify --workflow "*" --prompt")
        wf=${next#efk interview clarify --workflow }; wf=${wf% --prompt}
        echo '{"questions":[]}' | "$EFK" interview clarify --workflow "$wf" - > /dev/null ;;
      "efk interview done") break ;;
      *) echo "interview-defaults: unexpected next: $next" >&2; exit 1 ;;
    esac
    "$EFK" interview next > "$F"
    continue
  fi
  case "$id" in
    packs) a=sdlc ;; goals) a="ship small PRs" ;; amb.metrics) a="PRs merged" ;; sdlc.merge) a=REVIEWED ;;
    constraints|never|metrics|cadence|harness|sdlc.repo|amb.never) a="" ;;
    wf.*.inputs|wf.*.outputs|wf.*.checked_by|wf.*.ships_to|wf.*.example|wf.*.schedule) a=none ;;
    wf.*.who) a=efk ;;
    *) echo "interview-defaults: unknown question $id" >&2; exit 1 ;;
  esac
  "$EFK" interview answer "$id" "$a" > "$F"
done
"$EFK" interview done > /dev/null
for _ in 1 2 3 4 5; do
  HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 NO_PROXY= no_proxy= \
    "$EFK" discover --json > "$F"
  ids=$(json '" ".join(d.get("undecided") or [])')
  [ -z "$ids" ] && exit 0
  for id in $ids; do "$EFK" kit decline "$id" > /dev/null; done
done
echo "interview-defaults: discover still has undecided items" >&2; exit 1
