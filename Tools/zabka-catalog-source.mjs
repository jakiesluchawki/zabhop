export const officialURL = "https://www.zabka.pl/app/uploads/locator-store-data.json";
const retryableStatuses = new Set([403, 408, 425, 429, 500, 502, 503, 504]);
const flag = (value) => typeof value === "string" ? value.trim().toLowerCase() : value;
const isTrue = (value) => flag(value) === true || flag(value) === "true";
const isFalse = (value) => flag(value) === false || flag(value) === "false";
const cleanAddress = (value) => String(value || "")
  .replace(/<br\s*\/?\s*>/gi, " ").replace(/\s+/g, " ").trim();

export function buildOfficialCatalog(official, { previousCount, normalizeHours }) {
  if (!Array.isArray(official)) throw new Error("Official Żabka feed is not an array");
  const stats = { sourceRows: official.length, candidateRows: 0, previousCount,
    legacyRows: 0, locatorRows: 0, excludedRows: 0, duplicateRows: 0, conflictingHours: 0 };
  const reject = (reason) => { throw new Error(`${reason}; ${JSON.stringify(stats)}`); };
  const byId = new Map();
  for (const store of official) {
    if (!store || typeof store !== "object" || Array.isArray(store)) reject("Unrecognized Żabka record schema");
    if (isTrue(store.locatorPlanned) || isFalse(store.isVisible) || isFalse(store.active)) {
      stats.excludedRows += 1;
      continue;
    }
    // Since December 2026 the public locator omits active/storeId/isVisible.
    // Recognize its explicit schema, not every record with a missing active flag.
    const locator = typeof store.locationId === "string" && /^ID[0-9A-Z]+$/.test(store.locationId)
      && typeof store.isNano === "boolean";
    const legacy = typeof store.storeId === "string" && isTrue(store.active);
    if (!locator && !legacy) reject("Unrecognized Żabka record schema");
    if (store.active !== undefined && !isTrue(store.active)) reject("Unrecognized Żabka active flag");
    stats[locator ? "locatorRows" : "legacyRows"] += 1;
    stats.candidateRows += 1;
    const row = [locator ? store.locationId : store.storeId, Number(store.lat), Number(store.lon),
      cleanAddress(store.street), cleanAddress(store.town), normalizeHours(store.openingHours)];
    const existing = byId.get(row[0]);
    if (existing) {
      // Only the new locator is known to repeat physical locations. Never merge
      // different addresses/coordinates or silently choose one set of hours.
      if (!locator || JSON.stringify(existing.slice(0, 5)) !== JSON.stringify(row.slice(0, 5))) {
        reject("Refusing conflicting duplicate IDs");
      }
      stats.duplicateRows += 1;
      if (JSON.stringify(existing[5]) !== JSON.stringify(row[5])) {
        stats.conflictingHours += 1;
        existing[5] = existing[5] && row[5]
          ? existing[5].map((day, i) => JSON.stringify(day) === JSON.stringify(row[5][i]) ? day : null)
          : null;
      }
    } else {
      byId.set(row[0], row);
    }
  }
  const rows = [...byId.values()];
  if (rows.some(([id, lat, lon]) => typeof id !== "string" || !id.trim()
    || !Number.isFinite(lat) || lat < 48 || lat > 56
    || !Number.isFinite(lon) || lon < 13 || lon > 25)) {
    reject("Refusing catalog with invalid IDs or coordinates");
  }
  const uniqueIds = new Set(rows.map((row) => row[0]));
  if (rows.length < 10_000 || uniqueIds.size !== rows.length) {
    reject(`Refusing suspicious catalog: ${rows.length} rows, ${uniqueIds.size} unique IDs`);
  }
  if (rows.length < previousCount * 0.9) reject(`Refusing catalog shrink from ${previousCount} to ${rows.length}`);
  rows.sort((lhs, rhs) => lhs[0].localeCompare(rhs[0], "pl"));
  return { rows, stats };
}

// A successful HTTP response can still contain a partial catalog. Validate inside
// the retry boundary, before the caller is allowed to replace any published files.
export async function fetchOfficialCatalog({
  previousCount, normalizeHours, fetchImpl = fetch,
  retryDelaysMs = [5_000, 15_000, 45_000],
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onRetry = console.warn, now = Date.now, timeoutMs = 30_000
}) {
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    const url = new URL(officialURL);
    if (attempt) url.searchParams.set("_zabhop_retry", `${now()}-${attempt}`);
    let permanentHTTPError = false;
    try {
      const response = await fetchImpl(url.toString(), {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "application/json",
          Referer: "https://www.zabka.pl/znajdz-sklep/",
          "User-Agent": "ZabHop catalog refresh (https://github.com/jakiesluchawki/zabhop)",
          ...(attempt ? { "Cache-Control": "no-cache", Pragma: "no-cache" } : {})
        }
      });
      if (!response.ok) {
        permanentHTTPError = !retryableStatuses.has(response.status);
        await response.body?.cancel();
        throw new Error(`Official Żabka feed returned HTTP ${response.status}`);
      }
      let official;
      try {
        official = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error("Official Żabka feed returned invalid JSON");
        throw error;
      }
      const result = buildOfficialCatalog(official, { previousCount, normalizeHours });
      return { ...result, attempts: attempt + 1 };
    } catch (error) {
      if (permanentHTTPError || attempt === retryDelaysMs.length) throw error;
      const delay = retryDelaysMs[attempt];
      // Only aggregate validation diagnostics, never raw source records or contacts.
      onRetry(`Official Żabka feed attempt ${attempt + 1} failed: ${error.message}; retrying in ${delay / 1000}s`);
      await sleep(delay);
    }
  }
}
