import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countryContains, featureToElement, readFeatures, resolveExtractDownload, snapshotFromFeatures, validateExtractTime } from "./ImportOsmExtract.mjs";
import { catalogFromSnapshot } from "./RefreshOtherStores.mjs";

const timestamp = "2026-12-06T00:00:00Z";
const now = Date.parse("2026-12-06T15:00:00Z");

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
  const { rows } = catalogFromSnapshot(snapshot, []);
  assert.equal(rows.length, 10_020);
  assert.equal(rows[0].id, "osm-n-1");
  assert.equal(rows[0].hours[0], "360-1320");
  assert.throws(() => catalogFromSnapshot({ ...snapshot, elements: snapshot.elements.slice(0, 100) }, rows), /suspicious/);
  const previous = rows.map((row) => ({ ...row, chain: "Lidl" }));
  assert.throws(() => catalogFromSnapshot(snapshot, previous), /Lidl/);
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
