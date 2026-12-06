#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
temporary="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zabhop-osm-extract.XXXXXX")"
trap 'rm -rf "$temporary"' EXIT
pbf="$temporary/poland-latest.osm.pbf"
base="https://download.geofabrik.de/europe/poland"

# Large source files stay on the CI runner and are removed after the import.
# No extract, raw tags or tooling is added to the app or published on Pages.
curl --fail --location --proto '=https' --proto-redir '=https' \
  --retry 2 --retry-connrefused --retry-delay 20 --connect-timeout 30 --max-time 900 \
  "$base/poland-latest.osm.pbf.md5" --output "$temporary/checksum.md5"
expected="$(awk 'NR == 1 {print $1}' "$temporary/checksum.md5")"
[[ "$expected" =~ ^[0-9a-fA-F]{32}$ ]] || { echo "Invalid extract checksum" >&2; exit 1; }
curl --fail --location --proto '=https' --proto-redir '=https' \
  --retry 2 --retry-connrefused --retry-delay 20 --connect-timeout 30 --max-time 900 \
  "$base/poland-latest.osm.pbf" --output "$pbf"
printf '%s  %s\n' "$expected" "$pbf" | md5sum --check
timestamp="$(osmium fileinfo -g header.option.osmosis_replication_timestamp "$pbf")"

# Include the real country boundary, not just Geofabrik's approximate extract
# extent. Preserve referenced nodes/ways needed to assemble shop polygons.
osmium tags-filter "$pbf" nwr/shop r/ISO3166-1=PL --remove-tags -o "$temporary/shops.osm.pbf"
osmium export "$temporary/shops.osm.pbf" --attributes=type,id \
  --show-errors -f geojsonseq -o "$temporary/shops.geojsonseq"
node "$root/Tools/ImportOsmExtract.mjs" "$temporary/shops.geojsonseq" "$timestamp" "$temporary/snapshot.json"
# Reuse all existing per-chain, count, opening-hours and availability safeguards.
ZABHOP_OVERPASS_INPUT="$temporary/snapshot.json" node "$root/Tools/RefreshOtherStores.mjs"
