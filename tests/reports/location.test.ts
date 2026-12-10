import { test } from "node:test";
import assert from "node:assert/strict";
import { outsideArea, reportInput } from "../../src/features/reports/validation";
import {
  formatCoords,
  googleMapsUrl,
  openStreetMapUrl,
  parseStoredLocation,
} from "../../src/features/reports/location";

const report = (lat: number, lng: number) =>
  reportInput.safeParse({ category: "groapa", description: "", lat: String(lat), lng: String(lng) });

test("reports inside Moldova are accepted", () => {
  assert.equal(report(47.0105, 28.8638).success, true); // Chisinau
  assert.equal(report(47.7631, 27.9295).success, true); // Balti
  assert.equal(report(45.4675, 28.1994).success, true); // Giurgiulesti, the southern tip
  assert.equal(report(48.4718, 27.5977).success, true); // Naslavcea, the northern tip
});

test("reports outside the service area are refused with a clear message", () => {
  for (const [lat, lng] of [
    [44.4268, 26.1025], // Bucharest
    [50.4501, 30.5234], // Kyiv
    [46.4825, 30.7233], // Odesa
    [0, 0],
  ]) {
    const parsed = report(lat, lng);
    assert.equal(parsed.success, false, `${lat}, ${lng}`);
    assert.ok(parsed.error?.issues.some((issue) => issue.message === outsideArea));
  }
});

test("a location that isn't a number is still just invalid", () => {
  const parsed = reportInput.safeParse({ category: "groapa", lat: "abc", lng: "28.8" });
  assert.equal(parsed.success, false);
  assert.ok(!parsed.error?.issues.some((issue) => issue.message === outsideArea));
});

test("parseStoredLocation parses valid coordinates and rejects malformed or out-of-range strings", () => {
  assert.deepEqual(parseStoredLocation("47.024512,28.832189"), { lat: 47.024512, lng: 28.832189 });
  assert.deepEqual(parseStoredLocation(" 47.0245 , 28.8322 "), { lat: 47.0245, lng: 28.8322 });
  assert.deepEqual(parseStoredLocation("0,0"), { lat: 0, lng: 0 });
  assert.deepEqual(parseStoredLocation("-90,180"), { lat: -90, lng: 180 });
  assert.deepEqual(parseStoredLocation("90,-180"), { lat: 90, lng: -180 });

  for (const bad of [
    "",
    "   ",
    "47.0245",
    "47.0245,",
    ",28.8322",
    "47.0245,28.8322,100",
    "abc,28.8322",
    "NaN,28.8322",
    "Infinity,28.8322",
    "90.0001,28.8322",
    "-90.0001,28.8322",
    "47.0245,180.0001",
    "47.0245,-180.0001",
  ]) {
    assert.equal(parseStoredLocation(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("formatCoords formats coordinates with configurable precision", () => {
  assert.equal(formatCoords(47.0245123, 28.8321894), "47.024512, 28.832189");
  assert.equal(formatCoords(47.0245, 28.8322), "47.024500, 28.832200");
  assert.equal(formatCoords(47.0245123, 28.8321894, 4), "47.0245, 28.8322");
});

test("external map URL helpers produce valid Google Maps and OpenStreetMap links", () => {
  const gmaps = new URL(googleMapsUrl(47.0245123, 28.8321894));
  assert.equal(gmaps.protocol, "https:");
  assert.equal(gmaps.hostname, "www.google.com");
  assert.equal(gmaps.pathname, "/maps/search/");
  assert.equal(gmaps.searchParams.get("api"), "1");
  assert.equal(gmaps.searchParams.get("query"), "47.024512,28.832189");

  const osm = new URL(openStreetMapUrl(47.0245123, 28.8321894));
  assert.equal(osm.protocol, "https:");
  assert.equal(osm.hostname, "www.openstreetmap.org");
  assert.equal(osm.pathname, "/");
  assert.equal(osm.searchParams.get("mlat"), "47.024512");
  assert.equal(osm.searchParams.get("mlon"), "28.832189");
  assert.equal(osm.hash, "#map=18/47.024512/28.832189");
});
