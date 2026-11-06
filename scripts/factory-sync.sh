#!/usr/bin/env bash
# Re-initialise the factory after factory/draft.yaml changed. Starts a FRESH board; the old one is kept in .factory.bak-<ts>.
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

bak=""
ts="$(date -u +%Y%m%dT%H%M%SZ)"
if [ -d .factory ]; then
  bak=".factory.bak-$ts"
  mv .factory "$bak"
fi
if ! bun "$here/src/cli.ts" init --from "$draft"; then
  mv .factory ".factory.failed-$ts" 2>/dev/null || true
  if [ -n "$bak" ]; then mv "$bak" .factory; fi
  echo "factory-sync: init failed; previous .factory restored (partial output in .factory.failed-$ts)" >&2
  exit 1
fi
if [ -n "$bak" ]; then
  mkdir -p factory/history
  echo "$ts $bak events=$(wc -l < "$bak/events.jsonl" | tr -d ' ')" >> factory/history/index.txt
fi
echo "factory-sync: ok${bak:+, previous board kept in $bak}"
