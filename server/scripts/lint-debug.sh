#!/usr/bin/env bash
set -uo pipefail

out="$(./node_modules/.bin/tsc --noEmit --pretty false 2>&1)"
code=$?
printf '%s\n' "$out"
first="$(printf '%s\n' "$out" | grep -m1 'error TS' || true)"
if [ -n "$first" ]; then
  printf '::error::LINT_FIRST=%s\n' "$first"
fi
exit "$code"
