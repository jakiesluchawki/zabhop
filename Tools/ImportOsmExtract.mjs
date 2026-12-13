#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { groceryChain } from "./RefreshOtherStores.mjs";
import { CatalogSourceError, osmTimestamp, readSource } from "./catalog-quality.mjs";

export async function resolveExtractDownload(fetchImplementation = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  let url = new URL("https://download.geofabrik.de/europe/poland/poland-latest.osm.pbf");
  for (let redirects = 0; redirects < 4; redirects += 1) {
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await readSource(() => fetchImplementation(url, {
          method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(20_000)
        }));
        if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
        throw new CatalogSourceError("network", "Extract HEAD returned HTTP " + response.status);
      } catch (error) {
        if (!(error instanceof CatalogSourceError) || attempt === 2) throw error;
        await sleep(attempt === 0 ? 5_000 : 15_000);
      }
    }
    if (response.ok) return url.toString();
    if (![301, 302, 303, 307, 308].includes(response.status)) throw new Error(`Extract HEAD returned HTTP ${response.status}`);
    const location = response.headers.get("location");
    if (!location) throw new Error("Missing extract redirect");
    const next = new URL(location, url);
    if (!["http:", "https:"].includes(next.protocol) || next.hostname !== "download.geofabrik.de"
      || next.port || next.username || next.password || next.search || next.hash
      || !/^\/europe\/poland\/poland-(latest|\d{6})\.osm\.pbf$/.test(next.pathname)) {
      throw new Error("Unsafe extract redirect");
    }
    // Geofabrik advertises HTTP in its dated-file redirect. Keep the same
    // official host/path but require HTTPS throughout, including the checksum.
    next.protocol = "https:";
    url = next;
  }
  throw new Error("Too many extract redirects");
}

export function validateExtractTime(value, now = Date.now()) {
  return new Date(osmTimestamp(value, now)).toISOString();
}

function bounds(coordinates) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  function visit(value) {
    if (!Array.isArray(value) || !value.length) throw new Error("Invalid extract geometry");
    if (typeof value[0] === "number") {
      const [x, y] = value;
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) {
        throw new Error("Invalid extract coordinate");
      }
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
    } else value.forEach(visit);
  }
  visit(coordinates);
  return box;
}

function inBox([x, y], [minX, minY, maxX, maxY]) {
  return x >= minX && x <= maxX && y >= minY && y <= maxY;
}

function inRing(point, ring) {
  if (!inBox(point, ring.box)) return false;
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.points.length - 1; i < ring.points.length; j = i++) {
    const [xi, yi] = ring.points[i], [xj, yj] = ring.points[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function countryContains(geometry) {
  const polygons = geometry?.type === "Polygon" ? [geometry.coordinates]
    : geometry?.type === "MultiPolygon" ? geometry.coordinates : null;
  if (!polygons?.length) throw new Error("Missing polygon for Poland boundary");
  const prepared = polygons.map((polygon) => {
    if (!polygon.length) throw new Error("Empty Poland polygon");
    return polygon.map((points) => {
      if (points.length < 4 || JSON.stringify(points[0]) !== JSON.stringify(points.at(-1))) {
        throw new Error("Invalid Poland boundary ring");
      }
      return { points, box: bounds(points) };
    });
  });
  return (point) => prepared.some(([outer, ...holes]) => inRing(point, outer)
    && !holes.some((hole) => inRing(point, hole)));
}

export function featureToElement(feature) {
  const tags = feature?.properties;
  if (!groceryChain(tags)) return null;
  const type = tags["@type"], id = tags["@id"];
  if (!["node", "way", "relation"].includes(type) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Invalid OSM identity in extract");
  }
  const geometry = feature.geometry;
  if (!["Point", "LineString", "Polygon", "MultiPolygon"].includes(geometry?.type)) {
    throw new Error("Unsupported shop geometry in extract");
  }
  const [minX, minY, maxX, maxY] = bounds(geometry.coordinates);
  const center = { lon: (minX + maxX) / 2, lat: (minY + maxY) / 2 };
  // Keep the original OSM ID and bounding-box center used by Overpass out center.
  const cleanTags = Object.fromEntries(Object.entries(tags).filter(([key]) => !key.startsWith("@")));
  return { type, id, tags: cleanTags, ...(type === "node" ? center : { center }) };
}

export async function snapshotFromFeatures(features, timestamp, now = Date.now()) {
  const snapshotAt = validateExtractTime(timestamp, now);
  const elements = new Map();
  let boundary;
  let boundaryId;
  for await (const feature of features) {
    if (feature?.type !== "Feature") throw new Error("Invalid GeoJSON feature in extract");
    const tags = feature.properties || {};
    if (tags["ISO3166-1"] === "PL" && tags.admin_level === "2"
      && ["Polygon", "MultiPolygon"].includes(feature.geometry?.type)) {
      if (boundary && boundaryId !== tags["@id"]) throw new Error("Conflicting Poland boundaries");
      boundary = feature.geometry;
      boundaryId = tags["@id"];
    }
    const element = featureToElement(feature);
    if (!element) continue;
    const key = `${element.type}/${element.id}`;
    const previous = elements.get(key);
    // Osmium exports a closed way both as a line and as an area. Its bounding
    // box, identity and tags must agree; do not silently merge different stores.
    if (previous && JSON.stringify(previous) !== JSON.stringify(element)) {
      throw new Error(`Conflicting extract features for ${key}`);
    }
    elements.set(key, element);
  }
  const contains = countryContains(boundary);
  const withinPoland = [...elements.values()].filter((element) => {
    const coordinate = element.center || element;
    return contains([coordinate.lon, coordinate.lat]);
  });
  return { osm3s: { timestamp_osm_base: snapshotAt }, elements: withinPoland };
}

export async function* readFeatures(filename) {
  const input = fs.createReadStream(filename, { encoding: "utf8" });
  // RFC 8142 frames features with ASCII RS. readline also splits on U+2028
  // and U+2029, both legal inside a JSON string (even in an unrelated shop).
  let pending = "", separator;
  let record = 0;
  function parse(text) {
    record++;
    try { return JSON.parse(text); }
    catch { throw new SyntaxError("Invalid GeoJSON at extract record " + record); }
  }
  for await (const chunk of input) {
    pending += chunk;
    if (!separator) {
      pending = pending.trimStart();
      if (!pending) continue;
      separator = pending.startsWith("\x1e") ? "\x1e" : "\n";
      if (separator === "\x1e") pending = pending.slice(1);
    }
    const records = pending.split(separator);
    pending = records.pop();
    for (const text of records) {
      if (text.trim() || separator === "\x1e") yield parse(text);
    }
  }
  if (pending.trim() || separator === "\x1e") yield parse(pending);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "--resolve-download") {
      console.log(await resolveExtractDownload());
    } else {
      const [input, timestamp, output] = process.argv.slice(2);
      if (!input || !timestamp || !output) throw new Error("Usage: ImportOsmExtract.mjs input.geojsonseq timestamp output.json");
      const snapshot = await snapshotFromFeatures(readFeatures(input), timestamp);
      fs.writeFileSync(output, JSON.stringify(snapshot));
      console.log(JSON.stringify({ source: "Poland daily OSM extract", snapshotAt: timestamp, elements: snapshot.elements.length }));
    }
  } catch (error) {
    if (!(error instanceof CatalogSourceError)) throw error;
    console.error(error.message);
    process.exitCode = error.kind === "network" ? 75 : 65;
  }
}
