/**
 * The GeoJS answer the header's location is read from (`get.geojs.io/v1/ip/geo.json`), validated before anything reads it.
 *
 * The answer comes from a third party through the Anyone proxy: its shape is a claim,
 * not a fact. It used to be cast to a type and read with `Number(geo.latitude)`, so a
 * changed or hostile answer became NaN coordinates and arbitrary strings on screen.
 * Pure: no I/O, so the spec reads it directly.
 *
 * The rule: an object; every field absent (or null) or a string of at most
 * `GEOJS_FIELD_MAX_CHARS` characters; latitude and longitude, when present, numeric
 * strings within their ranges. Anything else throws `GeoJsInvalidError`, which names
 * the FIELD and never its value (the value is the exit node's location and address).
 *
 * And it must BE a location: an answer that carries an `error`, or no
 * `country_code` (the least the header shows), is GeoJS saying it has none for this
 * exit — `{}` and `{"error": …}` used to parse to an empty answer that the header held
 * as a real location, stopped retrying for and persisted. Two facts, two shapes: such an
 * answer throws `GeoJsNoLocationError`, named (`refusal: "no-location"`), never a value.
 */

/** The longest string any field may be. GeoJS's own fields are names, codes and an IP. */
export const GEOJS_FIELD_MAX_CHARS = 128;

export interface GeoJsAnswer {
  ip?: string;
  city?: string;
  region?: string;
  /** The full name ("Greece"). */
  country?: string;
  /** The ISO code ("GR"). */
  country_code?: string;
  latitude?: number;
  longitude?: number;
  organization_name?: string;
}

/**
 * GeoJS answered, and named no location: an `error` answer, or none of the country the
 * header needs. Not a location and not a malformed answer. Carries `refusal`, the name
 * the proxy keeps when it refuses the answer (`ProxyResponseInvalidError.refusal`): a
 * code of ours, never content.
 */
export class GeoJsNoLocationError extends Error {
  readonly refusal = GEOJS_NO_LOCATION;
  constructor(readonly why: "error-answer" | "no-country") {
    super(`geojs answer: no location (${why})`);
    this.name = "GeoJsNoLocationError";
  }
}

/** The refusal name of an answer that is no location. */
export const GEOJS_NO_LOCATION = "no-location";

export class GeoJsInvalidError extends Error {
  constructor(readonly field: string) {
    super(`geojs answer: ${field} is not what GeoJS answers`);
    this.name = "GeoJsInvalidError";
  }
}

const TEXT_FIELDS = [
  "ip",
  "city",
  "region",
  "country",
  "country_code",
  "organization_name",
] as const;

/** A field's string, or undefined when absent; anything else throws. */
function text(raw: Record<string, unknown>, field: string): string | undefined {
  const value = raw[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > GEOJS_FIELD_MAX_CHARS) {
    throw new GeoJsInvalidError(field);
  }
  return value;
}

/** GeoJS sends coordinates as strings ("37.9842"). A decimal, within ±`bound`. */
const DECIMAL = /^-?\d{1,3}(\.\d+)?$/;
function coordinate(
  raw: Record<string, unknown>,
  field: "latitude" | "longitude",
  bound: number,
): number | undefined {
  const value = text(raw, field);
  if (value === undefined) return undefined;
  if (!DECIMAL.test(value)) throw new GeoJsInvalidError(field);
  const n = Number(value);
  if (!Number.isFinite(n) || n < -bound || n > bound) throw new GeoJsInvalidError(field);
  return n;
}

export function parseGeoJs(raw: unknown): GeoJsAnswer {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GeoJsInvalidError("answer");
  }
  const obj = raw as Record<string, unknown>;
  const answer: GeoJsAnswer = {};
  for (const field of TEXT_FIELDS) {
    const value = text(obj, field);
    if (value !== undefined) answer[field] = value;
  }
  const latitude = coordinate(obj, "latitude", 90);
  if (latitude !== undefined) answer.latitude = latitude;
  const longitude = coordinate(obj, "longitude", 180);
  if (longitude !== undefined) answer.longitude = longitude;
  // MUTATION: an answer with no country taken as a location — `{}` and an error answer are
  // held as the header's place, never retried, and persisted.
  if (obj.error !== undefined && obj.error !== null) throw new GeoJsNoLocationError("error-answer");
  if (answer.country_code === undefined || answer.country_code === "") {
    throw new GeoJsNoLocationError("no-country");
  }
  return answer;
}

/**
 * What the header shows of a location, and all of it that is ever kept: the city and the country.
 * The exit node's address, operator and coordinates are read by nothing and never stored.
 */
export interface ShownLocation {
  city?: string;
  region?: string;
  /** The ISO code ("GR"). */
  country?: string;
  /** The full name ("Greece"). */
  country_name?: string;
}

/** The shown part of a GeoJS answer. */
export function shownLocation(geo: GeoJsAnswer): ShownLocation {
  return keptLocation({
    city: geo.city,
    region: geo.region,
    country: geo.country_code,
    country_name: geo.country,
  });
}

/**
 * The shown fields of a location as stored, and nothing else: an entry an earlier build cached
 * carried the address and coordinates too, which are dropped as it is read.
 */
export function keptLocation(stored: object): ShownLocation {
  const fields = stored as Readonly<Record<string, unknown>>;
  const kept: ShownLocation = {};
  for (const field of ["city", "region", "country", "country_name"] as const) {
    const value = fields[field];
    if (typeof value === "string") kept[field] = value;
  }
  return kept;
}
