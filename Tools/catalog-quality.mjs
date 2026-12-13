// Only known upstream failures can use the scheduled recovery window.
// Programming errors, filesystem errors and failed post-write checks stay fatal.
export class CatalogSourceError extends Error {
  constructor(kind, message, options) {
    super(message, options);
    this.kind = kind;
  }
}

// Only wrap the actual fetch/read operation. A bug while forming the query,
// normalizing data or writing files is not a provider outage.
export async function readSource(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof SyntaxError) throw new CatalogSourceError("quality", "Source returned invalid JSON");
    if (!(error instanceof TypeError) && !["TimeoutError", "AbortError"].includes(error.name)) throw error;
    const code = error.cause?.code;
    throw new CatalogSourceError("network", "fetch failed" + (code ? " (" + code + ")" : ""));
  }
}

export function hasOpeningHours(hours) {
  return Array.isArray(hours) && hours.some(day => typeof day === "string" && day.length > 0);
}

export function osmTimestamp(value, now = Date.now()) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp > now + 5 * 60_000 || now - timestamp > 72 * 3_600_000) {
    throw new CatalogSourceError("quality", "Refusing missing, future or stale OSM timestamp");
  }
  return timestamp;
}

// generatedAt is when the catalog changed, NOT when the provider took its
// snapshot. Record the latter only alongside a content change, never as a
// reason to bump a manifest or trigger a client download on its own.
export function sourceVersion(modified, previous, now = Date.now()) {
  if (!modified && !previous) return undefined;
  const timestamp = Date.parse(modified);
  if (!Number.isFinite(timestamp) || timestamp > now + 300_000
    || (previous && timestamp < Date.parse(previous))) {
    throw new CatalogSourceError("quality", "Missing, future or regressing source timestamp");
  }
  return new Date(timestamp).toISOString();
}

function location(row) {
  const [, lat, lon, street, town, hours] = row;
  return {
    key: lat.toFixed(4) + ":" + lon.toFixed(4),
    region: Math.floor(lat * 2) + ":" + Math.floor(lon * 2),
    street, town, hours
  };
}

function profile(rows) {
  const places = new Map(), regions = new Map();
  const coverage = { street: 0, town: 0, hours: 0, weekdays: 0 };
  for (const row of rows) {
    const { key, region, street, town, hours } = location(row);
    places.set(key, (places.get(key) || 0) + 1);
    regions.set(region, (regions.get(region) || 0) + 1);
    if (street) coverage.street++;
    if (town) coverage.town++;
    if (hasOpeningHours(hours)) coverage.hours++;
    // Sunday changes considerably with the trading calendar and the locator's
    // ambiguous midnight sentinel. Do not equate unknown with closed or open.
    if (hours) coverage.weekdays += hours.slice(0, 6).filter(Boolean).length;
  }
  return { places, regions, coverage };
}

export function checkOfficialCoverage(rows, previousRows) {
  const current = profile(rows);
  const previous = profile(previousRows);
  const reject = message => { throw new CatalogSourceError("quality", message); };
  // The official ID namespace changed in December. Count locations, including
  // their multiplicity, so new stores cannot conceal the loss of old ones.
  let missing = 0;
  for (const [key, count] of previous.places) {
    missing += Math.max(0, count - (current.places.get(key) || 0));
  }
  if (missing > previousRows.length * 0.02) reject("Refusing loss of " + missing + " previous locations");
  for (const [region, count] of previous.regions) {
    const remaining = current.regions.get(region) || 0;
    if (count >= 25 && remaining < count * 0.65) {
      reject("Refusing regional loss in " + region + ": " + count + " to " + remaining);
    }
  }
  for (const [field, before] of Object.entries(previous.coverage)) {
    const after = current.coverage[field];
    if (after < before * 0.98) reject("Refusing loss of " + field + " coverage: " + before + " to " + after);
  }
  return { missingLocations: missing, coverage: current.coverage };
}
