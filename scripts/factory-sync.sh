#!/usr/bin/env bash
# Apply configuration changes from factory/draft.yaml without wiping the board.
# Refuses while any task is claimed or submitted. Run in the main checkout only.
# Env: EFK_ROOT (default: repo root), EFK_DRAFT (default: $EFK_ROOT/factory/draft.yaml).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="${EFK_ROOT:-$here}"
draft="${EFK_DRAFT:-$root/factory/draft.yaml}"
cd "$root"

if [ -f .factory/board.json ]; then
  busy="$(bun -e 'const b=JSON.parse(await Bun.file(".factory/board.json").text());console.log(Object.values(b.tasks).filter(t=>t.status==="claimed"||t.status==="submitted").map(t=>t.task_id+":"+t.status).join(" "))')"
  if [ -n "$busy" ]; then
    echo "factory-sync: refused, in-flight tasks: $busy. Drain the board (verify or let claims expire), then retry." >&2
    exit 1
  fi
fi

if [ ! -f .factory/efk.yaml ]; then
  echo "factory-sync: .factory/efk.yaml not found. Run 'efk init --from $draft' first." >&2
  exit 1
fi

preview="$(bun "$here/src/cli.ts" apply "$draft")"
token="$(bun -e 'const p=JSON.parse(process.argv[1]);console.log(p.confirm||"")' "$preview")"
if [ -z "$token" ]; then
  echo "factory-sync: failed to get apply preview token" >&2
  exit 1
fi

approval="$(bun -e 'const c=Bun.YAML.parse(await Bun.file(".factory/efk.yaml").text());console.log(c.approval||"tty")')"
if [ "$approval" = "chat" ]; then
  bun "$here/src/cli.ts" apply "$draft" --by-chat --quote "factory-sync apply" --confirm "$token"
else
  python3 "$here/scripts/efk-tty.py" apply "$draft" --confirm "$token" --answer-from-prompt
fi

echo "factory-sync: ok"
