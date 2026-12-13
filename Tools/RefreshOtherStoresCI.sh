#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"

# One fresh national snapshot avoids combining twelve partial, differently
# dated replies. Never mix sources. Only an upstream outage (75) or a rejected
# candidate (65, before any write) may fall through to the next provider.
issue=network
attempt() {
  local status=0
  "$@" || status=$?
  case "$status" in
    0) exit 0 ;;
    65) issue=quality ;;
    75) ;;
    *) exit "$status" ;;
  esac
  echo "Source unavailable or rejected ($issue); previous catalog retained."
}

for provider in osm-france geofabrik; do
  echo "Trying Poland extract: $provider"
  ZABHOP_EXTRACT_SOURCE="$provider" attempt bash "$root/Tools/RefreshOtherStoresFromExtract.sh"
done
if [[ "${FORCE_EXTRACT:-false}" != true ]]; then
  echo "Both extracts unavailable or rejected; trying Overpass"
  attempt node "$root/Tools/RefreshOtherStores.mjs" --source-exit-code
fi

echo "issue=$issue" >> "${GITHUB_OUTPUT:?missing workflow output}"
