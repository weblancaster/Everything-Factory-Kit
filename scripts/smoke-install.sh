#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export BUN_INSTALL="$T/bun" PATH="$T/bun/bin:$PATH"
bun link
test -x "$BUN_INSTALL/bin/efk"
want="efk $(bun -e 'console.log((await import("./package.json")).default.version)')"
out=$(cd "$T" && efk --version)
test "$out" = "$want" || { echo "got '$out', want '$want'" >&2; exit 1; }
help=$(cd "$T" && efk --help)
for v in validate init plan approve next submit verify release run-loop doctor render board resume stats watch; do
  grep -q "^  $v\\b" <<<"$help" || { echo "help missing $v" >&2; exit 1; }
done
set +e
bout=$(cd "$T" && efk --bogus 2>"$T/err")
bcode=$?
set -e
test "$bcode" -ne 0 && test -z "$bout" && grep -q '"error_code":"USAGE"' "$T/err"
! grep -q '    at ' "$T/err"
echo SMOKE_OK
