#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
temporary="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zabhop-osm-extract.XXXXXX")"
trap 'rm -rf "$temporary"' EXIT
pbf="$temporary/poland.osm.pbf"
case "${ZABHOP_EXTRACT_SOURCE:-geofabrik}" in
  geofabrik) download_url="$(node "$root/Tools/ImportOsmExtract.mjs" --resolve-download)" ;;
  osm-france) download_url="https://download.openstreetmap.fr/extracts/europe/poland.osm.pbf" ;;
  *) echo "Unsupported Poland extract source" >&2; exit 1 ;;
esac
echo "Downloading verified Poland extract from $download_url"

# Large source files stay on the CI runner and are removed after the import.
# No extract, raw tags or tooling is added to the app or published on Pages.
download() {
  local status http attempt remaining
  local deadline=$((SECONDS + $3))
  # Never follow a redirect from the pinned HTTPS URL. Each provider has a
  # different PBF and checksum; never resume one provider's partial file on another.
  for attempt in 1 2 3; do
    remaining=$((deadline - SECONDS))
    ((remaining > 0)) || return 75
    status=0
    http="$(curl --fail --location --max-redirs 0 --proto '=https' --proto-redir '=https' \
      --continue-at - --connect-timeout 20 --max-time "$remaining" --speed-limit 32768 --speed-time 60 \
      --max-filesize "$4" \
      --write-out '%{response_code}' --silent --show-error "$1" --output "$2")" || status=$?
    case "$status:$http" in
      0:200|0:206) return 0 ;;
      6:*|7:*|18:*|28:*|52:*|55:*|56:*|92:*|22:408|22:429|22:5??) ;;
      *) echo "Unexpected extract response (curl $status, HTTP $http)" >&2; return 1 ;;
    esac
    if ((attempt < 3 && SECONDS + attempt * 15 < deadline)); then
      sleep "$((attempt * 15))"
    else
      return 75
    fi
  done
}
download "$download_url.md5" "$temporary/checksum.md5" 90 512
expected="$(awk 'NR == 1 {print $1}' "$temporary/checksum.md5")"
[[ "$expected" =~ ^[0-9a-fA-F]{32}$ ]] || { echo "Invalid extract checksum" >&2; exit 1; }
download "$download_url" "$pbf" 1500 3500000000
printf '%s  %s\n' "$expected" "$pbf" | md5sum -c -
timestamp="$(osmium fileinfo -g header.option.osmosis_replication_timestamp "$pbf")"

# Include the real country boundary, not just the provider's approximate extract
# extent. Preserve referenced nodes/ways needed to assemble shop polygons.
osmium tags-filter "$pbf" nwr/shop r/ISO3166-1=PL --remove-tags -o "$temporary/shops.osm.pbf"
osmium export "$temporary/shops.osm.pbf" --attributes=type,id \
  --show-errors -f geojsonseq -o "$temporary/shops.geojsonseq"
node "$root/Tools/ImportOsmExtract.mjs" "$temporary/shops.geojsonseq" "$timestamp" "$temporary/snapshot.json"
# Reuse all existing per-chain, count, opening-hours and availability safeguards.
ZABHOP_OVERPASS_INPUT="$temporary/snapshot.json" node "$root/Tools/RefreshOtherStores.mjs" --source-exit-code "$@"
