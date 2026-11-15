#!/bin/sh
# Regenerates internal/parity/testdata/*.expected.json from the committed v2 fixtures by running
# the TS reducer (bun) on temp copies. Never writes outside internal/parity/testdata.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for f in test/fixtures/v1/events.jsonl test/fixtures/watch/fail-loop.events.jsonl test/fixtures/watch/s1s2.events.jsonl; do
  name=$(echo "$f" | sed 's#test/fixtures/##; s#/#-#g; s#\.events\.jsonl$##; s#\.jsonl$##')
  cp "$root/$f" "$tmp/$name.jsonl"
  bun "$root/scripts/parity-expected.ts" "$tmp/$name.jsonl" > "$root/internal/parity/testdata/$name.expected.json"
  echo "wrote internal/parity/testdata/$name.expected.json"
done
