#!/usr/bin/env sh
# Runs every test suite with bun, one process per suite (module caches and the store root are
# per process). Exits non-zero if any suite fails.
cd "$(dirname "$0")" || exit 1
status=0
for suite in project store tools hook capture handlers client; do
  echo "== $suite"
  bun "$suite.ts" || status=1
done
if [ "$status" -ne 0 ]; then echo "Some suites failed."; fi
exit "$status"
