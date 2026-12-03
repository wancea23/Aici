import { test } from "node:test";
import assert from "node:assert/strict";
import { cellsNear } from "../../src/features/reports/cells";

// Distance in metres on the Earth's surface (haversine), to check against.
function meters(lat1: number, lng1: number, lat2: number, lng2: number) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6_371_008 * Math.asin(Math.sqrt(a));
}

test("a cell is the rounded point as one number", () => {
  // 47.011, 28.864 -> 47011 and 28864
  assert.ok(cellsNear(47.011, 28.864, 10).includes(47011028864));
});

test("every public point within the distance has its cell in the list", () => {
  // points from Moldova's south to north edge, odd decimals on purpose
  for (const [lat, lng] of [[47.0105, 28.8638], [45.4712, 28.1999], [48.5999, 27.0001], [46.83337, 29.4785]]) {
    const cells = new Set(cellsNear(lat, lng, 95));
    // every rounded point in a 600 m square around it
    for (let y = Math.round(lat * 1000) - 3; y <= Math.round(lat * 1000) + 3; y++) {
      for (let x = Math.round(lng * 1000) - 5; x <= Math.round(lng * 1000) + 5; x++) {
        if (meters(lat, lng, y / 1000, x / 1000) <= 95) {
          assert.ok(cells.has(y * 1_000_000 + x), `${y / 1000}, ${x / 1000} is missing near ${lat}, ${lng}`);
        }
      }
    }
  }
});

test("only a handful of cells are read, not the whole city", () => {
  const cells = cellsNear(47.0105, 28.8638, 95);
  assert.ok(cells.length > 0 && cells.length <= 12, `${cells.length} cells`);
});
