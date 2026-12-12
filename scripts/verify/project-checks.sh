#!/usr/bin/env bash
# Fast and full checks wired to the existing package.json scripts.
# A missing Bun or Node toolchain exits 2 (unverifiable). It does not exit 0.
set -euo pipefail
MODE="${1:---fast}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if ! command -v bun >/dev/null 2>&1; then
  echo "UNVERIFIABLE: bun is not on PATH (mode=$MODE). package.json engines require bun ^1.4.5." >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  echo "UNVERIFIABLE: node is not on PATH (mode=$MODE). package.json engines require node ^24.13.1." >&2
  exit 2
fi

run() {
  echo "+ $*"
  "$@"
}

fast() {
  run bun run fmt:check
  run bun run lint
  run bun run brand:check
  run bun run windows-runtime:check
  run bun run migrations:check
}

case "$MODE" in
  --fast)
    fast
    ;;
  --full)
    fast
    run bun run typecheck
    run bun run test
    ;;
  *)
    echo "usage: project-checks.sh --fast|--full" >&2
    exit 2
    ;;
esac
