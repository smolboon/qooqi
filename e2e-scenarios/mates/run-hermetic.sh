#!/usr/bin/env bash
# Every mates scenario config, in an order that fails fast on the short gates.
# Nothing here is skipped: the model is fake-agent, Stable/CLI billing is the
# loopback fake Account API, and gh is fake-gh. merge-proof points github.com
# fetches at 127.0.0.1:9. QOOQI_ENABLE_HOSTED_SERVICES stays unset.
# Stable and Stable Alto share one state directory, so they stay sequential.
set -euo pipefail
cd "$(dirname "$0")"

case "${QOOQI_ENABLE_HOSTED_SERVICES:-}" in
  1 | true | TRUE | yes | YES)
    echo "QOOQI_ENABLE_HOSTED_SERVICES must stay unset for mates scenarios." >&2
    exit 1
    ;;
esac
unset QOOQI_ENABLE_HOSTED_SERVICES QOOQI_AUTH_TOKEN GITHUB_TOKEN GH_TOKEN

export E2E_TELEMETRY_DISABLED=1

if [[ -z "${MATES_SCENARIO_DIR:-}" ]]; then
  MATES_SCENARIO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mates-scenarios.XXXXXX")"
  export MATES_SCENARIO_DIR
fi

run() {
  local config="$1"
  local output="$2"
  echo "=== ${config} -> ${output} ==="
  npx --no-install e2e run --config "$config" --output "$output"
}

run e2e.cli.config.ts .e2e/cli
run e2e.stable.config.ts .e2e/stable
run e2e.canary.config.ts .e2e/canary
run e2e.old-host.config.ts .e2e/old-host
run e2e.stable-alto.config.ts .e2e/stable-alto
run e2e.config.ts .e2e/default
