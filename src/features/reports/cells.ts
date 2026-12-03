// A cell is the point the public map shows, rounded to 3 decimals (about 100 m), written as one
// number: latitude * 1000 in the high digits, longitude * 1000 in the low six. 47.011, 28.864 is
// 47011028864. The database keeps it in reports.cell (see db/init.sql), the same formula in SQL.
//
// Why a number and not the map index: under row-level security Postgres only uses an index for a
// comparison it trusts not to leak rows the policy hides ("leakproof"). PostGIS's && is not marked
// that way, so the geom index was never used for these queries and every check read the whole
// table. Comparing numbers is leakproof, so a plain index on cell works under the policies.

const METERS_PER_DEGREE = 111_320;

// Every cell whose centre can be within `meters` of the point: the square around the circle, with
// 1% to spare for the rounding. The exact distance is still checked in SQL afterwards.
export function cellsNear(lat: number, lng: number, meters: number): number[] {
  const dLat = (meters * 1.01) / METERS_PER_DEGREE;
  // a degree of longitude gets shorter towards the poles
  const dLng = (meters * 1.01) / (METERS_PER_DEGREE * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  const cells: number[] = [];
  for (let y = Math.ceil((lat - dLat) * 1000); y <= Math.floor((lat + dLat) * 1000); y++) {
    for (let x = Math.ceil((lng - dLng) * 1000); x <= Math.floor((lng + dLng) * 1000); x++) {
      cells.push(y * 1_000_000 + x);
    }
  }
  return cells;
}
