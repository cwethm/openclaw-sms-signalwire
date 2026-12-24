#!/usr/bin/env bash
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
NODE=$(command -v node)
HARNESS=$(realpath "$1")
exec sudo unshare --net -- bash -c '
  set -eu
  ip link set lo up
  exec runuser -u "$1" -- env -i PATH="/usr/local/bin:/usr/bin:/bin" HOME="$2" USER="$1" LOGNAME="$1" GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted CI=true OPENCLAW_HOST_ROOT="$5" OPENCLAW_CLI="$6" SMS_PLUGIN_ARCHIVE="$7" SMS_PREFLIGHT_OUTPUT_DIR="$8" SMS_PREFLIGHT_ROOT="$9" "$3" "$4"
' _ "$(id -un)" "$HOME" "$NODE" "$HARNESS" "$OPENCLAW_HOST_ROOT" "$OPENCLAW_CLI" "$SMS_PLUGIN_ARCHIVE" "$SMS_PREFLIGHT_OUTPUT_DIR" "$SMS_PREFLIGHT_ROOT"
