#!/usr/bin/env bash
set -euo pipefail

ROOT="$(mktemp -d)"
mkdir -p "$ROOT/.factory"
cp test/fixtures/watch/efk.yaml "$ROOT/.factory/efk.yaml"
: > "$ROOT/.factory/events.jsonl"

echo "Demo root: $ROOT"
echo "Run: (cd $ROOT && efk watch)"

i=0
while IFS= read -r line; do
  i=$((i+1))
  printf '%s\n' "$line" >> "$ROOT/.factory/events.jsonl"
  echo "appended event $i"
  sleep 1.5
done < test/fixtures/watch/fail-loop.events.jsonl

echo "done"
