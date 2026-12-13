import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { countryContains, featureToElement, readFeatures, resolveExtractDownload, snapshotFromFeatures, validateExtractTime } from "./ImportOsmExtract.mjs";
import { catalogFromSnapshot } from "./RefreshOtherStores.mjs";

const timestamp = "2026-12-06T00:00:00Z";
const now = Date.parse("2026-12-06T15:00:00Z");

test("the extract script resumes a dropped transfer, classifies outages and refuses bad checksums", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-transfer-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./RefreshOtherStoresFromExtract.sh", import.meta.url));
  // Exercise the real shell, checksum tool, exit codes and cleanup without
  // fetching gigabytes. The stubbed network returns "abc" in two pieces.
  const run = scenario => spawnSync("bash", ["-c", `
    sleep() { :; }
    node() {
      if [[ "$2" == "--resolve-download" ]]; then echo "https://download.geofabrik.de/test"; fi
    }
    osmium() { echo "reached osmium" >&2; }
    curl() {
      local target
      [[ "$*" == *"--continue-at -"* ]] || return 2
      while [[ "$1" != "--output" ]]; do shift; done
      target="$2"
      if [[ "$target" == *.md5 ]]; then
        echo "900150983cd24fb0d6963f7d28e17f72" > "$target"
        echo 200
      elif [[ "$SCENARIO" == "down" ]]; then echo 503; return 22
      elif [[ "$SCENARIO" == "redirect" ]]; then echo 301; return 47
      elif [[ "$SCENARIO" == "bad" ]]; then echo "wrong" > "$target"; echo 200
      elif [[ ! -s "$target" ]]; then printf a > "$target"; echo 200; return 18
      else printf bc >> "$target"; echo 206
      fi
    }
    source "$0"
  `, script], { env: { ...process.env, RUNNER_TEMP: directory, SCENARIO: scenario }, encoding: "utf8", timeout: 5000 });
  const recovered = run("resume");
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stderr, /reached osmium/);
  for (const [scenario, code] of [["down", 75], ["redirect", 1], ["bad", 1]]) {
    const result = run(scenario);
    assert.equal(result.status, code, result.stderr);
    assert.doesNotMatch(result.stderr, /reached osmium/);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("a complete source wins; partial data, network loss and local defects stay distinct", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-sources-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./RefreshOtherStoresCI.sh", import.meta.url));
  const run = (first, second, last, force = false) => {
    const output = path.join(directory, "outputs");
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", `
      bash() {
        [[ "$1" == */RefreshOtherStoresFromExtract.sh ]] || return 88
        echo "stub: $ZABHOP_EXTRACT_SOURCE"
        case "$ZABHOP_EXTRACT_SOURCE" in
          osm-france) return "$FIRST" ;;
          geofabrik) return "$SECOND" ;;
          *) return 88 ;;
        esac
      }
      node() {
        [[ "$1" == */RefreshOtherStores.mjs && "$2" == --source-exit-code ]] || return 88
        echo "stub: overpass"
        return "$LAST"
      }
      source "$0"
    `, script], { env: { ...process.env, GITHUB_OUTPUT: output, FIRST: first, SECOND: second,
      LAST: last, FORCE_EXTRACT: String(force) }, encoding: "utf8", timeout: 5000 });
    const sources = [...result.stdout.matchAll(/^stub: (.+)$/gm)].map(m => m[1]);
    return [result.status, sources.join(","), fs.readFileSync(output, "utf8").trim()];
  };
  const both = "osm-france,geofabrik", all = both + ",overpass";
  assert.deepEqual(run(0, 1, 1), [0, "osm-france", ""]);
  assert.deepEqual(run(75, 0, 1), [0, both, ""]);
  assert.deepEqual(run(65, 75, 0), [0, all, ""]);
  assert.deepEqual(run(75, 75, 75), [0, all, "issue=network"]);
  assert.deepEqual(run(65, 75, 75), [0, all, "issue=quality"]);
  assert.deepEqual(run(75, 65, 0, true), [0, both, "issue=quality"]);
  assert.deepEqual(run(1, 0, 0), [1, "osm-france", ""]);
  assert.deepEqual(run(75, 1, 0), [1, both, ""]);
  assert.deepEqual(run(75, 75, 1), [1, all, ""]);
});

test("retries a transient HEAD failure, never an unsafe redirect", async () => {
  const waits = [];
  let requests = 0;
  const url = await resolveExtractDownload(async () => {
    requests++;
    if (requests === 1) throw new DOMException("timeout", "TimeoutError");
    if (requests === 2) return new Response(null, { status: 503 });
    return new Response(null, { status: 200 });
  }, ms => waits.push(ms));
  assert.match(url, /poland-latest\.osm\.pbf$/);
  assert.deepEqual(waits, [5000, 15000]);
  await assert.rejects(resolveExtractDownload(async () => new Response(null, { status: 502 }), () => {}),
    { kind: "network" });
});

test("pins the dated extract over HTTPS without accepting foreign redirects", async () => {
  const calls = [];
  const result = await resolveExtractDownload(async (url, options) => {
    calls.push(url.toString());
    assert.equal(options.method, "HEAD");
    assert.equal(options.redirect, "manual");
    return calls.length === 1
      ? new Response(null, { status: 307, headers: { Location: "http://download.geofabrik.de/europe/poland/poland-261205.osm.pbf" } })
      : new Response(null, { status: 200 });
  });
  assert.equal(result, "https://download.geofabrik.de/europe/poland/poland-261205.osm.pbf");
  assert.ok(calls.every((url) => url.startsWith("https://")));
  for (const location of ["https://evil.example/secret", "file:///etc/passwd", "https://download.geofabrik.de/other-file"]) {
    await assert.rejects(resolveExtractDownload(async () => new Response(null, { status: 307, headers: { location } })), /Unsafe/);
  }
  await assert.rejects(resolveExtractDownload(async () => new Response(null, { status: 403 })), /HTTP 403/);
});
const square = (minX, minY, maxX, maxY) => [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]];
const boundary = {
  type: "Feature", properties: { "@type": "relation", "@id": 49715, "ISO3166-1": "PL", admin_level: "2" },
  geometry: { type: "MultiPolygon", coordinates: [[square(14, 49, 24, 55)]] }
};
const shop = (id = 1, type = "node", geometry = { type: "Point", coordinates: [20, 52] }) => ({
  type: "Feature", geometry,
  properties: { "@type": type, "@id": id, shop: "supermarket", name: "Biedronka", opening_hours: "Mo-Sa 06:00-22:00; Su off" }
});

test("extract timestamp must be fresh, present and not in the future", () => {
  assert.equal(validateExtractTime(timestamp, now), "2026-12-06T00:00:00.000Z");
  for (const value of ["", "invalid", "2026-11-30T00:00:00Z", "2026-12-07T00:00:00Z"]) {
    assert.throws(() => validateExtractTime(value, now), /timestamp/);
  }
});

test("preserves original node, way and relation IDs and Overpass-compatible centers", () => {
  const node = featureToElement(shop());
  assert.equal(node.type, "node"); assert.equal(node.id, 1);
  assert.equal(node.lat, 52); assert.equal(node.lon, 20);
  assert.equal(node.tags["@id"], undefined);
  for (const type of ["way", "relation"]) {
    const element = featureToElement(shop(123, type, { type: "Polygon", coordinates: [square(19, 51, 21, 53)] }));
    assert.equal(element.type, type); assert.equal(element.id, 123);
    assert.deepEqual(element.center, { lat: 52, lon: 20 });
  }
  assert.equal(featureToElement({ ...shop(), properties: { ...shop().properties, name: "Unrelated shop" } }), null);
  assert.throws(() => featureToElement({ ...shop(), properties: { ...shop().properties, "@id": "1" } }), /identity/);
});

test("country filtering uses polygons, holes and islands, not the extract bounding box", () => {
  const contains = countryContains({ type: "MultiPolygon", coordinates: [
    [square(14, 49, 24, 55), square(19, 51, 21, 53)], [square(10, 50, 11, 51)]
  ] });
  assert.equal(contains([18, 52]), true);
  assert.equal(contains([20, 52]), false);
  assert.equal(contains([10.5, 50.5]), true);
  assert.equal(contains([12, 52]), false);
  assert.throws(() => countryContains({ type: "Point", coordinates: [20, 52] }), /boundary/);
});

test("requires a complete country boundary and rejects conflicting or malformed input", async () => {
  await assert.rejects(snapshotFromFeatures([shop()], timestamp, now), /boundary/);
  await assert.rejects(snapshotFromFeatures([boundary, { type: "wrong" }], timestamp, now), /feature/);
  await assert.rejects(snapshotFromFeatures([boundary, { ...boundary, properties: { ...boundary.properties, "@id": 99 } }], timestamp, now), /Conflicting/);
  const changed = shop(1, "node", { type: "Point", coordinates: [21, 52] });
  await assert.rejects(snapshotFromFeatures([boundary, shop(), changed], timestamp, now), /Conflicting extract features/);
});

test("deduplicates line and polygon representations and removes shops outside Poland", async () => {
  const polygon = shop(5, "way", { type: "Polygon", coordinates: [square(19, 51, 21, 53)] });
  const line = shop(5, "way", { type: "LineString", coordinates: square(19, 51, 21, 53) });
  const outside = shop(6, "node", { type: "Point", coordinates: [13, 52] });
  const snapshot = await snapshotFromFeatures([boundary, polygon, line, outside], timestamp, now);
  assert.equal(snapshot.elements.length, 1);
  assert.equal(snapshot.elements[0].id, 5);
});

test("extract feeds reuse existing count, per-chain and hours validation", async () => {
  const shops = Array.from({ length: 10_020 }, (_, i) => shop(i + 1));
  const snapshot = await snapshotFromFeatures([boundary, ...shops], timestamp, now);
  const { rows } = catalogFromSnapshot(snapshot, [], now);
  assert.equal(rows.length, 10_020);
  assert.equal(rows[0].id, "osm-n-1");
  assert.equal(rows[0].hours[0], "360-1320");
  assert.throws(() => catalogFromSnapshot({ ...snapshot, elements: snapshot.elements.slice(0, 100) }, rows, now), /suspicious/);
  const previous = rows.map((row) => ({ ...row, chain: "Lidl" }));
  assert.throws(() => catalogFromSnapshot(snapshot, previous, now), /Lidl/);
});

test("reads Osmium RFC8142 record separators and fails on truncated JSON", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-extract-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, "shops.geojsonseq");
  fs.writeFileSync(input, `\x1e${JSON.stringify(boundary)}\n\x1e${JSON.stringify(shop())}\n`);
  assert.equal((await snapshotFromFeatures(readFeatures(input), timestamp, now)).elements.length, 1);
  fs.appendFileSync(input, '\x1e{"type":');
  await assert.rejects(snapshotFromFeatures(readFeatures(input), timestamp, now), SyntaxError);
});

test("Unicode line and paragraph separators inside tags are not feature boundaries", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-framing-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, "shops.geojsonseq");
  const unrelated = shop(2);
  unrelated.properties = { shop: "bakery", operator: "Piekarnia\u2028Dobra\u2029Bułka" };
  const grocery = shop(3);
  grocery.properties.note = "Ł".repeat(90_000) + "\u2028test";
  const features = [boundary, unrelated, grocery];
  for (const prefix of ["\x1e", ""]) {
    fs.writeFileSync(input, features.map(f => prefix + JSON.stringify(f) + "\n").join(""));
    const snapshot = await snapshotFromFeatures(readFeatures(input), timestamp, now);
    assert.equal(snapshot.elements.length, 1);
    assert.equal(snapshot.elements[0].tags.note, grocery.properties.note);
  }
  fs.writeFileSync(input, "\x1e" + JSON.stringify(boundary) + "\n\x1e");
  await assert.rejects(snapshotFromFeatures(readFeatures(input), timestamp, now), /Invalid GeoJSON at extract record 2/);
});
