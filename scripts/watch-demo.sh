#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/.factory/runs"
cp "$ROOT/test/fixtures/watch/efk.yaml" "$TMP/.factory/efk.yaml"
: > "$TMP/.factory/events.jsonl"

echo "demo root: $TMP"
echo "run: (cd $TMP && bun $ROOT/src/cli.ts watch --port 4747)"

i=0
while IFS= read -r line; do
  i=$((i + 1))
  printf '%s\n' "$line" >> "$TMP/.factory/events.jsonl"
  echo "appended event $i"
  sleep 1.5
done < "$ROOT/test/fixtures/watch/fail-loop.events.jsonl"

echo "done"
