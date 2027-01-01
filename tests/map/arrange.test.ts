import { test } from "node:test";
import assert from "node:assert/strict";
import { arrangePins } from "../../src/features/map/arrange";

// 1 degree is 1000 px here, from the top left corner
const at = (r: { lat: number; lng: number }) => ({ x: r.lng * 1000, y: r.lat * 1000 });
const report = (id: string, x: number, y: number) => ({ id, lng: x / 1000, lat: y / 1000 });

test("close pins share a bubble, the others stand alone, far away ones are left out", () => {
  const list = [report("a", 100, 100), report("b", 130, 110), report("c", 300, 300), report("far", 900, 100)];
  const { single, groups } = arrangePins(list, 11, 400, 400, at);
  assert.deepEqual(groups.map((g) => g.map((r) => r.id)), [["a", "b"]]);
  assert.deepEqual([...single], ["0.3,0.3"]);
});

test("at street level every spot is on its own", () => {
  const { single, groups } = arrangePins([report("a", 100, 100), report("b", 130, 110)], 15, 400, 400, at);
  assert.equal(groups.length, 0);
  assert.equal(single.size, 2);
});
