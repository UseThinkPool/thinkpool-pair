#!/usr/bin/env bash
# update-local-service.sh — roll the account bridge through the package's authoritative
# immutable-runtime installer. This wrapper deliberately owns no plist/cache logic.
# service.mjs stages the exact tarball, arms a one-shot launchd handoff, verifies the
# replacement, and rolls back on failure.
#
# Usage:  bash bridge/update-local-service.sh [version]   (defaults to latest published)
set -euo pipefail
LABEL=io.thinkpool.pair.account
U=$(id -u)
NPX="$(command -v npx || echo /usr/local/bin/npx)"

VER="${1:-$(npm view thinkpool-pair version 2>/dev/null || true)}"
[ -n "$VER" ] || { echo "✗ could not resolve target version (pass one explicitly)"; exit 1; }
[[ "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]] || { echo "✗ invalid version: $VER"; exit 1; }
echo "▸ updating $LABEL → thinkpool-pair@$VER through the atomic runtime installer"

# Never share the user's ~/.npm/_npx execution tree. A legacy service may still be
# running while this command stages its replacement; an isolated cache prevents that
# service from deleting the updater package underneath this process.
CACHE=$(mktemp -d "${TMPDIR:-/tmp}/thinkpool-pair-update.XXXXXX")
trap 'rm -rf "$CACHE"' EXIT
NPM_CONFIG_CACHE="$CACHE" "$NPX" -y --prefer-online "thinkpool-pair@$VER" install-service

echo "▸ reloaded; waiting for $VER to come up…"
for _ in $(seq 1 30); do
  live=$(launchctl print "gui/$U/$LABEL" 2>/dev/null || true)
  if grep -F "runtimes/$VER/node_modules/thinkpool-pair/bridge.mjs" <<<"$live" >/dev/null && grep -F "state = running" <<<"$live" >/dev/null; then
    echo "✓ account bridge now running immutable thinkpool-pair@$VER"
    exit 0
  fi
  sleep 2
done
echo "✗ did not confirm the $VER runtime within 60s" >&2
exit 1
