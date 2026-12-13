import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildOfficialCatalog, fetchOfficialCatalog, officialURL } from "./zabka-catalog-source.mjs";

const require = createRequire(import.meta.url);
const { normalizeOfficialHours } = require("../store-hours.js");
const options = { previousCount: 13_300, normalizeHours: normalizeOfficialHours };
const feed = (count = 13_302) => Array.from({ length: count }, (_, i) => ({
  storeId: `Z${String(i).padStart(5, "0")}`, active: "true", isVisible: true,
  lat: 52, lon: 19, street: "Test<br>  1", town: "Testowo",
  openingHours: { "mon-sat": "06:00:00 - 23:00:00", sun: "09:00:00 - 20:00:00" }
}));
const ok = (data = feed()) => ({ ok: true, json: async () => data });
const locatorFeed = () => feed().map(({ storeId, active, isVisible, ...store }, i) => ({
  ...store, locationId: `ID${String(i).padStart(5, "0")}`, isNano: false
}));

test("accepts the December public locator without the removed internal fields", () => {
  const records = locatorFeed();
  records[0].locationId = "ID0A002";
  records[0].isNano = true;
  const { rows, stats } = buildOfficialCatalog(records, options);
  assert.equal(rows.length, 13_302);
  assert.equal(stats.locatorRows, 13_302);
  assert.equal(stats.legacyRows, 0);
  assert.ok(rows.some(([id]) => id === "ID0A002"));
  assert.ok(rows.every((row) => row.length === 6));
});

test("new schema still excludes planned, hidden and explicitly inactive stores", () => {
  const records = locatorFeed();
  records.push(...[
    { locatorPlanned: true }, { locatorPlanned: " TRUE " }, { active: false },
    { active: "false" }, { isVisible: false }, { isVisible: "false" }
  ].map((patch) => ({ ...records[0], ...patch })));
  const { rows, stats } = buildOfficialCatalog(records, options);
  assert.equal(rows.length, 13_302);
  assert.equal(stats.excludedRows, 6);
});

test("unknown schema or active flag cannot silently become an active store", () => {
  for (const patch of [{ active: undefined }, { active: "yes" }, { storeId: undefined }]) {
    const records = feed(); Object.assign(records[0], patch);
    assert.throws(() => buildOfficialCatalog(records, options), /Unrecognized/);
  }
  for (const patch of [{ locationId: "bad" }, { isNano: undefined }, { active: 1 }]) {
    const records = locatorFeed(); Object.assign(records[0], patch);
    assert.throws(() => buildOfficialCatalog(records, options), /Unrecognized/);
  }
});

test("deduplicates only identical physical locations, and makes conflicting hours unknown", () => {
  const records = locatorFeed();
  const duplicate = { ...records[0], openingHours: { ...records[0].openingHours, sun: false } };
  records.push(duplicate, records[0]);
  const result = buildOfficialCatalog(records, options);
  assert.equal(result.rows.length, 13_302);
  assert.equal(result.stats.duplicateRows, 2);
  const row = result.rows.find(([id]) => id === records[0].locationId);
  assert.equal(row[5][6], null);
  assert.deepEqual(row[5][0], normalizeOfficialHours(records[0].openingHours)[0]);
  assert.deepEqual(result.rows, buildOfficialCatalog(records.toReversed(), options).rows);
  const identical = locatorFeed(); identical.push(identical[0]);
  assert.equal(buildOfficialCatalog(identical, options).stats.conflictingHours, 0);
  for (const patch of [{ lat: 53 }, { street: "Different 2" }, { town: "Another town" }]) {
    const conflicting = locatorFeed(); conflicting.push({ ...conflicting[0], ...patch });
    assert.throws(() => buildOfficialCatalog(conflicting, options), /conflicting duplicate IDs/);
  }
});

function harness(responses, overrides = {}) {
  const calls = [], delays = [], warnings = [];
  return {
    calls, delays, warnings,
    run: () => fetchOfficialCatalog({ ...options, retryDelaysMs: [5, 15, 45],
      sleep: async (ms) => delays.push(ms), onRetry: (text) => warnings.push(text), now: () => 123,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        const response = responses[Math.min(calls.length - 1, responses.length - 1)];
        if (response instanceof Error) throw response;
        return response;
      }, ...overrides })
  };
}

test("partial HTTP 200 catalog is retried with a fresh cache key before publication", async () => {
  const h = harness([ok(feed(6485)), ok()]);
  const result = await h.run();
  assert.equal(result.rows.length, 13_302);
  assert.equal(result.attempts, 2);
  assert.deepEqual(h.delays, [5]);
  assert.equal(h.calls[0].url, officialURL);
  assert.equal(new URL(h.calls[1].url).searchParams.get("_zabhop_retry"), "123-1");
  assert.equal(h.calls[1].init.headers["Cache-Control"], "no-cache");
  assert.ok(h.calls[0].init.signal instanceof AbortSignal);
  assert.match(h.warnings[0], /6485/);
});

test("persistent partial catalogs exhaust four attempts without lowering the guard", async () => {
  const h = harness([ok(feed(6485))]);
  await assert.rejects(h.run(), /Refusing suspicious catalog.*6485/);
  assert.equal(h.calls.length, 4);
  assert.deepEqual(h.delays, [5, 15, 45]);
  assert.equal(new Set(h.calls.map(({ url }) => url)).size, 4);
});

test("a later outage cannot downgrade evidence of an incomplete source", async () => {
  const h = harness([ok(feed(6485)), { ok: false, status: 503 }]);
  await assert.rejects(h.run(), { kind: "quality" });
  assert.equal(h.calls.length, 4);
});

test("a stale cached feed cannot roll back a newer official snapshot", async () => {
  const previousModifiedAt = "2026-12-10T07:00:00Z";
  const now = () => Date.parse("2026-12-12T12:00:00Z");
  const dated = value => ({ ...ok(), headers: new Headers({ "Last-Modified": value }) });
  const h = harness([dated("Wed, 09 Dec 2026 10:00:00 GMT"), dated("Sat, 12 Dec 2026 10:02:03 GMT")],
    { previousModifiedAt, now });
  assert.equal((await h.run()).sourceModifiedAt, "2026-12-12T10:02:03.000Z");
  assert.equal(h.calls.length, 2);
  for (const response of [ok(), dated("bad value"), dated("Wed, 16 Dec 2026 10:00:00 GMT")]) {
    await assert.rejects(harness([response], { now, previousModifiedAt, retryDelaysMs: [] }).run(), { kind: "quality" });
  }
});

test("rejects significant shrink, invalid shapes, duplicate IDs and invalid coordinates", () => {
  assert.throws(() => buildOfficialCatalog(feed(11_000), options), /shrink/);
  assert.throws(() => buildOfficialCatalog({}, options), /not an array/);
  for (const patch of [{ storeId: "" }, { lat: null }, { lon: "" }, { lat: "oops" }, { lon: 30 }]) {
    const records = feed(); Object.assign(records[0], patch);
    assert.throws(() => buildOfficialCatalog(records, options), /invalid IDs or coordinates/);
  }
  const duplicate = feed(); duplicate[0].storeId = duplicate[1].storeId;
  assert.throws(() => buildOfficialCatalog(duplicate, options), /duplicate IDs/);
});

test("normalizes active flags and excludes hidden, planned and inactive stores", () => {
  const records = feed();
  records[0].active = true;
  records.push(...[
    { active: false }, { active: "false" }, { isVisible: false },
    { isVisible: "false" }, { locatorPlanned: true }, { locatorPlanned: "true" }
  ].map((patch, i) => ({ ...records[0], storeId: `excluded-${i}`, ...patch })));
  const result = buildOfficialCatalog(records, options);
  assert.equal(result.rows.length, 13_302);
  assert.equal(result.rows[0][3], "Test 1");
  assert.deepEqual(result.rows[0][5], normalizeOfficialHours(records[0].openingHours));
});

test("retries transient HTTP and network errors, but not HTTP 404", async () => {
  for (const status of [403, 408, 429, 500, 502, 503, 504]) {
    let cancelled = false;
    const h = harness([{ ok: false, status, body: { cancel: async () => { cancelled = true; } } }, ok()]);
    assert.equal((await h.run()).attempts, 2);
    assert.equal(cancelled, true);
  }
  assert.equal((await harness([new TypeError("fetch failed"), ok()]).run()).attempts, 2);
  const h = harness([{ ok: false, status: 404 }]);
  await assert.rejects(h.run(), /HTTP 404/);
  assert.equal(h.calls.length, 1);
});

test("invalid JSON is retried without leaking source snippets to logs", async () => {
  const bad = { ok: true, json: async () => { throw new SyntaxError("private source snippet"); } };
  const h = harness([bad, ok()]);
  assert.equal((await h.run()).attempts, 2);
  assert.match(h.warnings[0], /invalid JSON/);
  assert.doesNotMatch(h.warnings[0], /private/);
  await assert.rejects(harness([bad]).run(), /invalid JSON/);
});

test("respects throttling without polling through a long Retry-After or retrying a broken parser", async () => {
  const limited = value => new Response(null, { status: 429, headers: { "Retry-After": value } });
  const retry = harness([limited("12"), ok()]);
  assert.equal((await retry.run()).attempts, 2);
  assert.deepEqual(retry.delays, [12_000]);
  const busy = harness([limited("600")]);
  await assert.rejects(busy.run(), { kind: "network" });
  assert.equal(busy.calls.length, 1);
  const broken = harness([ok()], { normalizeHours() { throw new Error("parser bug"); } });
  await assert.rejects(broken.run(), /parser bug/);
  assert.equal(broken.calls.length, 1);
  const changed = harness([ok([{ newFormat: true }])]);
  await assert.rejects(changed.run(), { kind: "schema" });
  assert.equal(changed.calls.length, 1);
});

test("rejects ambiguous visibility flags and malformed address fields", () => {
  for (const patch of [{ isVisible: "maybe" }, { locatorPlanned: 1 }, { town: {} }, { street: ["test"] }]) {
    assert.throws(() => buildOfficialCatalog([{ ...feed(1)[0], ...patch }], options), { kind: "schema" });
  }
});

test("replacement stores cannot mask a lost district, missing addresses or lost schedules", () => {
  const records = feed();
  for (const row of records.slice(0, 40)) row.lat = 54;
  const previousRows = buildOfficialCatalog(records, options).rows;
  const build = (count, patch) => buildOfficialCatalog(
    records.map((row, i) => i < count ? { ...row, ...patch } : row), { ...options, previousRows });
  assert.throws(() => build(20, { lat: 51 }), /regional loss/);
  assert.throws(() => build(350, { lat: 51 }), /previous locations/);
  assert.throws(() => build(350, { town: null }), /town coverage/);
  assert.throws(() => build(350, { street: "" }), /street coverage/);
  assert.throws(() => build(350, { openingHours: {} }), /hours coverage/);
  assert.throws(() => build(350, { openingHours: { sun: "09:00-20:00" } }), /weekdays coverage/);
  const replaced = records.map((row, i) => ({ ...row, storeId: "new" + i, openingHours: { "mon-sat": "06:00-23:00" } }));
  assert.equal(buildOfficialCatalog(replaced, { ...options, previousRows }).stats.missingLocations, 0);
});

test("rejected import leaves existing web, native and manifest files untouched", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zabhop-catalog-test-"));
  try {
    fs.mkdirSync(path.join(temp, "Tools"));
    fs.mkdirSync(path.join(temp, "ZabHop/Resources"), { recursive: true });
    for (const file of ["Tools/RefreshZabkaCatalog.mjs", "Tools/zabka-catalog-source.mjs", "Tools/catalog-quality.mjs", "store-hours.js",
      "stores.json", "stores-manifest.json", "ZabHop/Resources/stores.json"]) {
      fs.copyFileSync(path.join(root, file), path.join(temp, file));
    }
    const protectedFiles = ["stores.json", "stores-manifest.json", "ZabHop/Resources/stores.json"];
    const before = protectedFiles.map((file) => fs.readFileSync(path.join(temp, file)));
    const input = path.join(temp, "partial.json");
    fs.writeFileSync(input, JSON.stringify(feed(6485)));
    const run = spawnSync(process.execPath, ["Tools/RefreshZabkaCatalog.mjs"], {
      cwd: temp, env: { ...process.env, ZABHOP_OFFICIAL_INPUT: input }, encoding: "utf8"
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Refusing suspicious catalog/);
    const output = path.join(temp, "actions-output");
    const ci = (mock, args = []) => spawnSync(process.execPath, ["--input-type=module", "-e",
      "globalThis.fetch = async () => { " + mock + " }; await import('./Tools/RefreshZabkaCatalog.mjs');",
      "--", "--report-source-issue", ...args], {
      cwd: temp, env: { ...process.env, GITHUB_OUTPUT: output, ZABHOP_OFFICIAL_INPUT: "" }, encoding: "utf8", timeout: 5000
    });
    // A real manifest carries the source watermark after the first refresh.
    // Match it here so these cases exercise schema rejection, not a stale feed.
    const manifest = JSON.parse(before[1]);
    const headers = JSON.stringify({ "Last-Modified": manifest.sourceModifiedAt || manifest.generatedAt });
    const schema = ci("return Response.json([{ changedSchema: true }], { headers: " + headers + " })");
    assert.equal(schema.status, 0, schema.stderr);
    assert.match(schema.stderr, /Unrecognized/);
    assert.equal(fs.readFileSync(output, "utf8"), "issue=schema\n");
    const limited = ci("return new Response(null, {status: 429, headers: {'Retry-After': '600'}})");
    assert.equal(limited.status, 0, limited.stderr);
    assert.equal(fs.readFileSync(output, "utf8"), "issue=schema\nissue=network\n");
    assert.equal(ci("throw new Error('broken import')").status, 1);
    assert.equal(ci("return Response.json({}, { headers: " + headers + " })", ["--dry-run"]).status, 1);
    assert.equal(fs.readFileSync(output, "utf8"), "issue=schema\nissue=network\n");
    protectedFiles.forEach((file, i) => assert.deepEqual(fs.readFileSync(path.join(temp, file)), before[i]));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
