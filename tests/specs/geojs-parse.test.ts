/**
 * The GeoJS answer is validated before the header reads it: an object, each
 * field absent or a short string, the coordinates numeric strings in range. Anything
 * else throws by the field's name, never its value.
 */
import {
  GEOJS_FIELD_MAX_CHARS,
  GEOJS_NO_LOCATION,
  GeoJsInvalidError,
  GeoJsNoLocationError,
  keptLocation,
  parseGeoJs,
  shownLocation,
} from "@/shared/geoJs";
import * as fs from "node:fs";
import * as path from "node:path";

const GOOD = {
  ip: "203.0.113.7",
  city: "Athens",
  region: "Attica",
  country: "Greece",
  country_code: "GR",
  latitude: "37.9842",
  longitude: "23.7353",
  organization_name: "AS64500 Example Hosting",
  // GeoJS sends more than the header reads: ignored, whatever their type.
  accuracy: 100,
  timezone: "Europe/Athens",
};

describe("parseGeoJs", () => {
  it("reads GeoJS's own answer, the coordinates as numbers", () => {
    expect(parseGeoJs(GOOD)).toEqual({
      ip: "203.0.113.7",
      city: "Athens",
      region: "Attica",
      country: "Greece",
      country_code: "GR",
      latitude: 37.9842,
      longitude: 23.7353,
      organization_name: "AS64500 Example Hosting",
    });
  });

  it("takes an answer with every other field absent or null, the country present", () => {
    expect(parseGeoJs({ country_code: "GR" })).toEqual({ country_code: "GR" });
    expect(parseGeoJs({ country_code: "GR", city: null, latitude: null })).toEqual({
      country_code: "GR",
    });
  });

  it.each([
    ["an empty answer", {}, "no-country"],
    ["every field null", { city: null, latitude: null }, "no-country"],
    ["an empty country", { country_code: "", city: "Athens" }, "no-country"],
    ["coordinates and no country", { latitude: "1", longitude: "2" }, "no-country"],
    ["an error answer", { error: "unknown ip" }, "error-answer"],
    ["an error answer that names a country", { ...GOOD, error: "x" }, "error-answer"],
  ])("%s is no location, named — never an empty location", (_n, raw, why) => {
    let thrown: unknown;
    try {
      parseGeoJs(raw);
    } catch (err) {
      thrown = err;
    }
    // MUTATION: the country not required — `{}` is held as the header's place.
    expect(thrown).toBeInstanceOf(GeoJsNoLocationError);
    expect(thrown).toMatchObject({ why, refusal: GEOJS_NO_LOCATION });
  });

  it("takes the coordinates' extremes", () => {
    expect(parseGeoJs({ country_code: "GR", latitude: "-90", longitude: "180" })).toEqual({
      country_code: "GR",
      latitude: -90,
      longitude: 180,
    });
  });

  it.each([
    ["a string", "Athens"],
    ["an array", [GOOD]],
    ["null", null],
    ["a number", 7],
  ])("refuses %s as the answer", (_name, raw) => {
    expect(() => parseGeoJs(raw)).toThrow(GeoJsInvalidError);
  });

  it.each([
    ["city", 7],
    ["city", { name: "Athens" }],
    ["country_code", ["GR"]],
    ["organization_name", "x".repeat(GEOJS_FIELD_MAX_CHARS + 1)],
    // MUTATION: the coordinates read with Number() again — NaN, Infinity and hex pass.
    ["latitude", "abc"],
    ["latitude", "91"],
    ["latitude", "Infinity"],
    ["latitude", "0x10"],
    ["latitude", ""],
    ["latitude", 37.98],
    ["longitude", "-180.5"],
    ["longitude", "1e2"],
  ])("refuses %s = %p, naming the field and not the value", (field, value) => {
    let thrown: unknown;
    try {
      parseGeoJs({ ...GOOD, [field]: value });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(GeoJsInvalidError);
    expect((thrown as GeoJsInvalidError).field).toBe(field);
    if (typeof value === "string" && value.length > 2) {
      expect((thrown as Error).message).not.toContain(value);
    }
  });

  it("takes a field of exactly the bound", () => {
    const city = "x".repeat(GEOJS_FIELD_MAX_CHARS);
    expect(parseGeoJs({ country_code: "GR", city }).city).toBe(city);
  });
});

describe("only what the header shows is held and stored", () => {
  it("an answer keeps the city, region and country, never the address, operator or coordinates", () => {
    const shown = shownLocation(parseGeoJs(GOOD));
    // MUTATION: the address put back in the mapping — named here.
    expect(shown).toEqual({
      city: "Athens",
      region: "Attica",
      country: "GR",
      country_name: "Greece",
    });
  });

  it("an entry an earlier build cached loses its address and coordinates as it is read", () => {
    const old = {
      city: "Athens",
      country: "GR",
      country_name: "Greece",
      latitude: 37.98,
      longitude: 23.72,
      ip: "203.0.113.7",
      org: "Example Hosting",
    };
    expect(keptLocation(old)).toEqual({ city: "Athens", country: "GR", country_name: "Greece" });
  });

  it("the header's provider maps, loads and stores through these two only", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "contexts", "LocationContext.tsx"),
      "utf8",
    );
    expect(source).toMatch(/const data: LocationData = shownLocation\(geo\);/);
    expect(source).toMatch(/return keptLocation\(cached\.data\);/);
    // MUTATION: the cache written with the whole value — named here.
    expect(source).toMatch(/data: keptLocation\(data\), timestamp: Date\.now\(\)/);
    expect(source).not.toMatch(/latitude|longitude|organization_name|geo\.ip\b/);
  });
});
