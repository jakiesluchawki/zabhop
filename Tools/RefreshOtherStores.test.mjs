import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildOverpassQuery,
  catalogFromSnapshot,
  detectChain,
  defaultEndpoints,
  fetchChainBatch,
  fetchOverpassBatches,
  groceryChain,
  hasFreshAllDayEvidence,
  isClearlyUnavailable,
  manifestFor,
  mergeOverpassSnapshots,
  osmId,
  overpassChainBatches,
  overpassRetryDelay,
  validateCatalog
} from "./RefreshOtherStores.mjs";

const snapshotTimestamp = "2026-08-23T08:00:00.000Z";
const snapshotAt = Date.parse(snapshotTimestamp);

function element(id, tags = {}) {
  return {
    type: "node",
    id,
    lat: 52.2 + (id % 100) / 10_000,
    lon: 21.0 + (id % 100) / 10_000,
    tags: { shop: "supermarket", name: "Biedronka", ...tags }
  };
}

function fresh(elements) {
  return { osm3s: { timestamp_osm_base: new Date().toISOString() }, elements };
}

function snapshotWith(overrides = []) {
  const elements = Array.from({ length: 10_020 }, (_, index) => element(index + 1, {
    opening_hours: "Mo-Sa 06:00-22:00; Su off"
  }));
  for (const [index, replacement] of overrides.entries()) elements[index] = replacement;
  return { osm3s: { timestamp_osm_base: snapshotTimestamp }, elements };
}

test("recognizes supported chains, coordinates and stable OSM IDs", () => {
  assert.equal(detectChain({ brand: "ALDI Nord" }), "ALDI");
  assert.equal(detectChain({ name: "Carrefour Express" }), "Carrefour");
  assert.equal(detectChain({ operator: "Delikatesy Centrum" }), "Delikatesy Centrum");
  assert.equal(detectChain({ name: "EUROSPAR" }), "SPAR");
  assert.equal(detectChain({ name: "Dinozaur zabawki" }), null);
  assert.equal(osmId({ type: "way", id: 123 }), "osm-w-123");
  assert.equal(osmId({ type: "relation", id: 321 }), "osm-r-321");
});

test("only food stores can be matched; misleading names and an operator's other brands are not chains", () => {
  for (const tags of [
    { name: "Lombard Dino" }, { name: "Fryzjer męski Hair Factory", shop: "hairdresser", brand: "Kaufland" },
    { name: "Kwiaciarnia Stokrotka", shop: "florist" }, { name: "Orange Kraków Kaufland", shop: "mobile_phone" },
    { name: "Centrum Handlowe Auchan", shop: "mall" }, { name: "Żabka", operator: "Carrefour" },
    { name: "Żabka", brand: "Lewiatan" }, { name: "Dino", brand: "Other brand" },
    { name: "Niepowiązany sklep", operator: "Kaufland" }, { name: "Stokrotka", shop: "florist" }
  ]) assert.equal(groceryChain({ shop: "supermarket", ...tags }), null, tags.name);
  for (const [name, chain] of [["Moje Auchan", "Auchan"], ["Mini Lewiatan", "Lewiatan"],
    ["Dino Market", "Dino"], ["Sklep spożywczy Lewiatan", "Lewiatan"], ["SPAR Express", "SPAR"],
    ['Sklep Spożywczy "Lewiatan"', "Lewiatan"], ["Delikatesy Stokrotka", "Stokrotka"]]) {
    assert.equal(groceryChain({ shop: "convenience", name }), chain);
  }
  assert.equal(groceryChain({ name: "Easy Auchan", shop: "convenience", brand: "BP" }), "Auchan");
  assert.equal(groceryChain({ name: "Spar Express", shop: "convenience", brand: "Avia" }), "SPAR");
  assert.equal(groceryChain({ name: "Lidl", shop: "supermarket;general" }), "Lidl");
  assert.equal(groceryChain({ name: "Biedronka", brand: "Delikatesy Centrum", shop: "supermarket" }), null);
  assert.equal(groceryChain({ name: "Bar Burger", brand: "Lewiatan", shop: "convenience", amenity: "fast_food" }), null);
  for (const { chain, values } of overpassChainBatches) {
    for (const name of values) assert.equal(groceryChain({ shop: "supermarket", name }), chain, name);
  }
});

test("re-checks prior local variants by numeric OSM IDs, never reuses raw names or obsolete rows", async () => {
  const batches = overpassChainBatches.filter(b => b.chain === "Lewiatan");
  const previousRows = [
    { chain: "Lewiatan", name: "Lewiatan", id: "osm-n-4" },
    { chain: "Lewiatan", name: "Lewiatan markowy", id: "osm-n-25" },
    { chain: "Lewiatan", name: "Lewiatan marki", id: "osm-n-25" },
    { chain: "Lewiatan", name: "Sezam-Lewiatan", id: "osm-w-56" },
    { chain: "Lewiatan", name: "Lewiatan Bukowo", id: "osm-r-78" },
    { chain: "Lewiatan", name: "Untrusted", id: "osm-n-123);out;" },
    { chain: "Dino", name: "Dino Krasocin", id: "osm-n-300" }
  ];
  const [result] = await fetchOverpassBatches({ batches, previousRows,
    fetchBatch: async batch => ({ query: buildOverpassQuery(batch), snapshot: fresh([element(4)]) }) });
  assert.match(result.query, /node\(id:25\);/);
  assert.match(result.query, /way\(id:56\);/);
  assert.match(result.query, /relation\(id:78\);/);
  assert.doesNotMatch(result.query, /Bukowo|Sezam|Untrusted|123|300|id:4\)/);
  assert.deepEqual(result.snapshot.elements.map(e => e.id), [4]);
});

test("only provider rounding noise is ignored when the same store has moved", () => {
  const source = snapshotWith();
  const original = catalogFromSnapshot(source, [], snapshotAt).rows;
  source.elements[0].lat += 5e-8;
  source.elements[1].lon -= 5e-8;
  assert.deepEqual(catalogFromSnapshot(source, original, snapshotAt).rows, original);
  source.elements[0].lat += 0.0001;
  assert.equal(catalogFromSnapshot(source, original, snapshotAt).rows.find(r => r.id === "osm-n-1").lat, source.elements[0].lat);
});

test("fresh batches cannot conceal a stale, missing or future snapshot", () => {
  const good = { osm3s: { timestamp_osm_base: snapshotTimestamp }, elements: [element(1)] };
  for (const timestamp of [undefined, "invalid", "2026-08-19T10:00:00Z", "2026-08-24T10:00:00Z"]) {
    const bad = { osm3s: { timestamp_osm_base: timestamp }, elements: [element(2)] };
    assert.throws(() => mergeOverpassSnapshots([bad, good], snapshotAt), { kind: "quality" });
    assert.throws(() => catalogFromSnapshot(bad, [], snapshotAt), { kind: "quality" });
  }
});

test("a single deadline bounds requests, backoff and the delay between chains", async () => {
  let time = snapshotAt;
  let count = 0;
  const options = { budgetMs: 5_000, now: () => time, pause: assert.fail,
    endpoints: ["https://primary.example/api/interpreter"] };
  await assert.rejects(fetchOverpassBatches({ ...options, fetchImplementation: async () => {
    count++;
    return new Response(null, { status: 502 });
  } }), /exceeds time budget/);
  assert.equal(count, 1);
  await assert.rejects(fetchOverpassBatches({ ...options, fetchBatch: async () => {
    time += 4_000;
    return { snapshot: fresh([element(1)]) };
  } }), /time budget exhausted/);
});

test("uses independent default operators instead of retrying the private.coffee alias", () => {
  assert.deepEqual(defaultEndpoints, [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter"
  ]);
});

test("exponential backoff grows within bounds and respects longer Retry-After", () => {
  const response = new Response("", { status: 502 });
  assert.deepEqual([0, 1, 2, 3, 4].map((attempt) => overpassRetryDelay(response, 0, attempt)),
    [7_000, 14_000, 28_000, 56_000, 60_000]);
  assert.equal(overpassRetryDelay(new Response("", { headers: { "Retry-After": "30" } }), 0, 1), 30_000);
  assert.equal(overpassRetryDelay(new Response("", { headers: { "Retry-After": "1" } }), 0, 1), 14_000);
});

test("HTML error pages with HTTP 200 are rejected before selecting a healthy backup", async () => {
  const endpoints = ["https://primary.example/api/interpreter", "https://backup.example/api/interpreter"];
  const result = await fetchChainBatch(overpassChainBatches[0], 1, 12, {
    endpoints, pause: async () => {},
    fetchImplementation: async (endpoint) => endpoint === endpoints[0]
      ? new Response("<html>database unavailable</html>", { headers: { "Content-Type": "text/html" } })
      : Response.json(fresh([element(1)]))
  });
  assert.equal(result.source, endpoints[1]);
});

test("network failure diagnostics retain the cause without publishing partial results", async () => {
  await assert.rejects(fetchChainBatch(overpassChainBatches[0], 1, 12, {
    endpoints: ["https://primary.example/api/interpreter"], pause: async () => {},
    fetchImplementation: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); }
  }), /fetch failed \(ECONNRESET\)/);
});

test("queries each store chain using exact indexed OSM tags instead of global regex scans", () => {
  const kaufland = overpassChainBatches.find((batch) => batch.chain === "Kaufland");
  const query = buildOverpassQuery(kaufland);
  assert.match(query, /\["brand"="Kaufland"\]/);
  assert.match(query, /\["name"="Kaufland"\]/);
  assert.doesNotMatch(query, /\["(?:brand|name|operator)"~/);
  assert.doesNotMatch(query, /Biedronka|Carrefour|Stokrotka/);
  assert.equal(overpassChainBatches.length, 12);
});

test("filters Poland once after bounded indexed lookups, including every SPAR alias", () => {
  for (const batch of overpassChainBatches) {
    const query = buildOverpassQuery(batch);
    assert.match(query, /area\["ISO3166-1"="PL"\]\["admin_level"="2"\]->\.poland;/);
    assert.equal(query.match(/\(area\.poland\)/g)?.length, 1);
    assert.match(query, /\)->\.candidates;\nnwr\.candidates\(area\.poland\);\nout center;/);
    const statements = query.split("\n").filter((line) => line.startsWith("  nwr"));
    assert.equal(statements.length, new Set(batch.values).size * 2);
    for (const value of batch.values) {
      for (const tag of ["brand", "name"]) {
        assert.ok(statements.includes(`  nwr["shop"]["${tag}"="${value}"](48,13,56,25);`));
      }
    }
  }
});

test("escapes and deduplicates exact values without changing query structure", () => {
  const query = buildOverpassQuery({ values: ['A "quoted" \\ shop', 'A "quoted" \\ shop'] });
  assert.equal(query.split("\n").filter((line) => line.startsWith("  nwr")).length, 2);
  assert.ok(query.includes('["brand"="A \\"quoted\\" \\\\ shop"]'));
});

test("gives backup providers the full server timeout plus response-transfer time", async (t) => {
  const timeouts = [];
  const requests = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  const endpoints = ["https://primary.example/api/interpreter", "https://backup.example/api/interpreter"];
  const result = await fetchChainBatch(overpassChainBatches[3], 4, 12, {
    endpoints,
    fetchImplementation: async (endpoint, request) => {
      requests.push(request);
      if (endpoint === endpoints[0]) throw new DOMException("Timed out", "TimeoutError");
      return Response.json(fresh([element(1, { name: "SPAR" })]));
    },
    pause: async () => {}
  });

  assert.equal(result.source, endpoints[1]);
  assert.deepEqual(timeouts, [75_000, 75_000]);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.match(request.body.get("data"), /\[timeout:60\]/);
    assert.ok(request.signal instanceof AbortSignal);
  }
});

test("rejects incomplete, malformed and empty success responses before falling back", async () => {
  const endpoints = ["https://primary.example/api/interpreter", "https://backup.example/api/interpreter"];
  for (const invalid of [
    { elements: [element(1)], remark: "runtime error: Query timed out" },
    { elements: [] },
    { error: "missing elements" }
  ]) {
    const calls = [];
    const result = await fetchChainBatch(overpassChainBatches[3], 4, 12, {
      endpoints,
      fetchImplementation: async (endpoint) => {
        calls.push(endpoint);
        return Response.json(endpoint === endpoints[0] ? invalid : fresh([element(2)]));
      },
      pause: async () => {}
    });
    assert.deepEqual(calls, endpoints);
    assert.equal(result.source, endpoints[1]);
    assert.equal(result.snapshot.elements[0].id, 2);
  }
});

test("fails after bounded timeout retries instead of publishing an incomplete chain", async () => {
  const endpoints = ["https://primary.example/api/interpreter", "https://backup.example/api/interpreter"];
  const calls = [];
  const pauses = [];
  await assert.rejects(fetchChainBatch(overpassChainBatches[3], 4, 12, {
    endpoints,
    fetchImplementation: async (endpoint) => {
      calls.push(endpoint);
      throw new DOMException("Timed out", "TimeoutError");
    },
    pause: async (delay) => pauses.push(delay)
  }), /Every Overpass provider failed for SPAR/);
  assert.deepEqual(calls, [...endpoints, ...endpoints]);
  assert.deepEqual(pauses, [60_000]);
});

test("a partial timeout response cannot overwrite either catalog or its manifest", (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-other-stores-"));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  fs.mkdirSync(path.join(temporaryRoot, "Tools"));
  fs.mkdirSync(path.join(temporaryRoot, "ZabHop", "Resources"), { recursive: true });
  for (const file of ["Tools/RefreshOtherStores.mjs", "Tools/catalog-quality.mjs", "store-hours.js"]) {
    fs.copyFileSync(path.join(root, file), path.join(temporaryRoot, file));
  }
  const originalFiles = new Map([
    ["other-stores.json", '[{"id":"original-public"}]'],
    ["ZabHop/Resources/other-stores.json", '[{"id":"original-bundled"}]'],
    ["other-stores-manifest.json", '{"sha256":"original-manifest"}']
  ]);
  for (const [file, data] of originalFiles) fs.writeFileSync(path.join(temporaryRoot, file), data);
  const input = path.join(temporaryRoot, "partial.json");
  fs.writeFileSync(input, JSON.stringify({ ...snapshotWith(), remark: "runtime error: Query timed out" }));

  const result = spawnSync(process.execPath, ["Tools/RefreshOtherStores.mjs"], {
    cwd: temporaryRoot,
    env: { ...process.env, ZABHOP_OVERPASS_INPUT: input },
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /incomplete response/);
  const ci = spawnSync(process.execPath, ["Tools/RefreshOtherStores.mjs", "--source-exit-code"], {
    cwd: temporaryRoot, env: { ...process.env, ZABHOP_OVERPASS_INPUT: input }, encoding: "utf8", timeout: 5000
  });
  assert.equal(ci.status, 65);
  assert.match(ci.stderr, /incomplete response/);
  const missing = spawnSync(process.execPath, ["Tools/RefreshOtherStores.mjs", "--source-exit-code"], {
    cwd: temporaryRoot, env: { ...process.env, ZABHOP_OVERPASS_INPUT: input + ".missing" }, encoding: "utf8", timeout: 5000
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  for (const [file, data] of originalFiles) {
    assert.equal(fs.readFileSync(path.join(temporaryRoot, file), "utf8"), data);
  }
});

test("overload, bad data and coding mistakes are not interchangeable failures", async () => {
  const run = fetchImplementation => fetchChainBatch(overpassChainBatches[0], 1, 1, {
    endpoints: ["https://primary.example"], pause: async () => {}, fetchImplementation
  });
  await assert.rejects(run(async () => new Response(null, { status: 503 })), { kind: "network" });
  await assert.rejects(run(async () => Response.json({ elements: [] })), { kind: "quality" });
  await assert.rejects(run(async () => Response.json({ elements: [element(1)] })), { kind: "quality" });
  const bug = new ReferenceError("broken code");
  await assert.rejects(run(async () => { throw bug; }), error => error === bug);
  await assert.rejects(fetchOverpassBatches({ batches: [overpassChainBatches[0]], budgetMs: 2000,
    endpoints: ["https://primary.example"], fetchImplementation: async () => Response.json({ elements: [] }),
    pause: assert.fail }), { kind: "quality" });
});

test("honors safe Retry-After delays without busy loops or unbounded waits", () => {
  const now = Date.parse("2026-08-23T08:00:00.000Z");
  const response = (retryAfter) => new Response("", {
    status: 429,
    headers: retryAfter == null ? {} : { "Retry-After": retryAfter }
  });

  assert.equal(overpassRetryDelay(response(null), now), 7_000);
  assert.equal(overpassRetryDelay(response("9"), now), 9_000);
  assert.equal(overpassRetryDelay(response("0"), now), 5_000);
  assert.equal(overpassRetryDelay(response("999"), now), 60_000);
  assert.equal(overpassRetryDelay(response("nonsense"), now), 7_000);
  assert.equal(
    overpassRetryDelay(response("Sun, 23 Aug 2026 08:00:12 GMT"), now),
    12_000
  );
});

test("retries primary Overpass provider after temporary throttling before using backups", async () => {
  const batch = overpassChainBatches[0];
  const primary = "https://primary.example/api/interpreter";
  const backup = "https://backup.example/api/interpreter";
  const calls = [];
  const pauses = [];
  const responses = [
    new Response("", { status: 429, headers: { "Retry-After": "8" } }),
    new Response("", { status: 503 }),
    Response.json(fresh([element(1)]))
  ];

  const result = await fetchChainBatch(batch, 1, 12, {
    endpoints: [primary, backup],
    fetchImplementation: async (endpoint) => {
      calls.push(endpoint);
      return responses.shift();
    },
    pause: async (delay) => pauses.push(delay)
  });

  assert.equal(result.source, primary);
  assert.equal(result.snapshot.elements.length, 1);
  assert.deepEqual(calls, [primary, primary, primary]);
  assert.deepEqual(pauses, [8_000, 14_000]);
});

test("retries transient primary gateway failures before using backups", async () => {
  const batch = overpassChainBatches[0];
  const primary = "https://primary.example/api/interpreter";
  const backup = "https://backup.example/api/interpreter";

  for (const status of [502, 504]) {
    const calls = [];
    const pauses = [];

    const result = await fetchChainBatch(batch, 1, 12, {
      endpoints: [primary, backup],
      fetchImplementation: async (endpoint) => {
        calls.push(endpoint);
        return calls.length === 1
          ? new Response("", { status })
          : Response.json(fresh([element(1)]));
      },
      pause: async (delay) => pauses.push(delay)
    });

    assert.equal(result.source, primary);
    assert.deepEqual(calls, [primary, primary], `HTTP ${status} should stay on the primary provider`);
    assert.deepEqual(pauses, [7_000]);
  }
});

test("falls back after bounded primary rate-limit retries", async () => {
  const batch = overpassChainBatches[0];
  const primary = "https://primary.example/api/interpreter";
  const backup = "https://backup.example/api/interpreter";
  const calls = [];
  const pauses = [];

  const result = await fetchChainBatch(batch, 1, 12, {
    endpoints: [primary, backup],
    fetchImplementation: async (endpoint) => {
      calls.push(endpoint);
      return endpoint === primary
        ? new Response("", { status: 429 })
        : Response.json(fresh([element(1)]));
    },
    pause: async (delay) => pauses.push(delay)
  });

  assert.equal(result.source, backup);
  assert.deepEqual(calls, [primary, primary, primary, backup]);
  assert.deepEqual(pauses, [7_000, 14_000]);
});

test("paces consecutive chain batches without delaying the first request", async () => {
  const batches = overpassChainBatches.slice(0, 3);
  const events = [];

  const results = await fetchOverpassBatches({
    batches,
    fetchBatch: async (batch, position, total) => {
      events.push(["fetch", batch.chain, position, total]);
      return { chain: batch.chain, snapshot: { elements: [element(position)] } };
    },
    pause: async (delay) => events.push(["pause", delay])
  });

  assert.equal(results.length, 3);
  assert.deepEqual(events, [
    ["fetch", batches[0].chain, 1, 3],
    ["pause", 2_000],
    ["fetch", batches[1].chain, 2, 3],
    ["pause", 2_000],
    ["fetch", batches[2].chain, 3, 3]
  ]);
});

test("deduplicates stores returned by overlapping chain batches before final validation", () => {
  const shared = element(1, { brand: "Carrefour", name: "Lewiatan" });
  const first = {
    osm3s: { timestamp_osm_base: "2026-08-23T08:00:00.000Z" },
    elements: [shared, element(2)]
  };
  const second = {
    osm3s: { timestamp_osm_base: "2026-08-23T08:01:00.000Z" },
    elements: [shared, element(3)]
  };
  const merged = mergeOverpassSnapshots([{ snapshot: first }, { snapshot: second }], snapshotAt + 60_000);
  assert.equal(merged.elements.length, 3);
  assert.equal(merged.osm3s.timestamp_osm_base, snapshotTimestamp);
  assert.throws(() => mergeOverpassSnapshots([]), /No successful Overpass batches/);
});

test("rejects closed, future and inaccessible stores", () => {
  assert.equal(isClearlyUnavailable(element(1, { "disused:shop": "supermarket" }), snapshotAt), true);
  assert.equal(isClearlyUnavailable(element(1, { opening_date: "2026-12-01" }), snapshotAt), true);
  assert.equal(isClearlyUnavailable(element(1, { access: "no" }), snapshotAt), true);
  assert.equal(isClearlyUnavailable(element(1, { name: "Biedronka (nieczynna)" }), snapshotAt), true);
  assert.equal(isClearlyUnavailable(element(1, { end_date: "2026-08-20" }), snapshotAt), true);
  assert.equal(isClearlyUnavailable(element(1), snapshotAt), false);
});

test("trusts 24/7 only after a recent, non-future survey", () => {
  const fresh = element(1, { opening_hours: "24/7", "check_date:opening_hours": "2026-08-20" });
  const stale = element(2, { opening_hours: "24/7", check_date: "2023-08-20" });
  const future = element(3, { opening_hours: "24/7", check_date: "2027-08-20" });
  const undated = element(4, { opening_hours: "24/7" });

  assert.equal(hasFreshAllDayEvidence(fresh, snapshotAt), true);
  assert.equal(hasFreshAllDayEvidence(stale, snapshotAt), false);
  assert.equal(hasFreshAllDayEvidence(future, snapshotAt), false);
  assert.equal(hasFreshAllDayEvidence(undated, snapshotAt), false);

  const { rows, summary } = catalogFromSnapshot(snapshotWith([fresh, stale, future, undated]), [], snapshotAt);
  assert.deepEqual(rows.find((row) => row.id === "osm-n-1").hours, Array(7).fill("0-1440"));
  for (const id of [2, 3, 4]) {
    assert.equal(Object.hasOwn(rows.find((row) => row.id === `osm-n-${id}`), "hours"), false);
  }
  assert.equal(summary.trustedAllDay, 1);
  assert.equal(summary.rejectedStaleAllDay, 3);
});

test("preserves validated hours, holiday rules and structured addresses", () => {
  const store = element(1, {
    name: "Biedronka Warszawa",
    "addr:street": "Puławska",
    "addr:housenumber": "17A",
    "addr:city": "Warszawa",
    opening_hours: "Mo-Sa 06:00-22:00; Su,PH off"
  });
  const { rows } = catalogFromSnapshot(snapshotWith([store]), [], snapshotAt);
  const row = rows.find((candidate) => candidate.id === "osm-n-1");
  assert.equal(row.street, "Puławska 17A");
  assert.equal(row.town, "Warszawa");
  assert.deepEqual(row.hours, Array(6).fill("360-1320").concat(""));
  assert.equal(row.holidaysClosed, true);
});

test("refuses small catalogs, duplicates and suspicious data loss", () => {
  assert.throws(() => validateCatalog([], []), /only 0 stores/);
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    id: `osm-n-${index + 1}`,
    chain: "Biedronka"
  }));
  assert.throws(() => validateCatalog(rows, Array(12_000).fill({ chain: "Biedronka" })), /catalog shrink/);
  const duplicated = [...rows];
  duplicated[1] = duplicated[0];
  assert.throws(() => validateCatalog(duplicated, []), /duplicate/);
  const previousWithHours = rows.map((row) => ({ ...row, hours: Array(7).fill("360-1320") }));
  assert.throws(() => validateCatalog(rows, previousWithHours), /opening-hours coverage/);
});

test("growth elsewhere cannot conceal lost IDs, addresses or schedules at a smaller chain", () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    id: "osm-n-" + (i + 1), chain: i < 150 ? "SPAR" : "Dino",
    street: "Ulica 1", town: "Testowo", hours: Array(7).fill("360-1320")
  }));
  const changed = (count, patch) => rows.map((row, i) => i < count ? { ...row, ...patch(i) } : row);
  assert.throws(() => validateCatalog(changed(320, i => ({ id: "osm-w-" + (i + 1) })), rows), /previous OSM stores/);
  assert.throws(() => validateCatalog(changed(600, () => ({ town: "" })), rows), /town coverage/);
  assert.throws(() => validateCatalog(changed(600, () => ({ street: "" })), rows), /street coverage/);
  assert.throws(() => validateCatalog(changed(150, () => ({ hours: Array(7).fill(null) })), rows), /SPAR opening hours/);
});

test("manifest is stable for identical content and matches the iOS contract", () => {
  const rows = [{ id: "osm-n-1" }];
  const data = Buffer.from(JSON.stringify(rows));
  const first = manifestFor(rows, data);
  const previous = { ...first, generatedAt: "2026-07-12T06:02:20.000Z" };
  const repeated = manifestFor(rows, data, previous);
  assert.equal(repeated.generatedAt, previous.generatedAt);
  assert.equal(repeated.schemaVersion, 1);
  assert.equal(repeated.catalogPath, "other-stores.json");
  assert.equal(repeated.storeCount, 1);
  assert.match(repeated.sha256, /^[a-f0-9]{64}$/);
  const dated = { ...previous, sourceModifiedAt: "2026-07-12T06:00:00.000Z" };
  assert.deepEqual(manifestFor(rows, data, dated, snapshotTimestamp), dated);
  const changed = Buffer.from("changed");
  assert.throws(() => manifestFor(rows, changed, dated, "2026-07-10T12:00:00Z"), { kind: "quality" });
  assert.equal(manifestFor(rows, changed, dated, snapshotTimestamp).sourceModifiedAt, snapshotTimestamp);
});
