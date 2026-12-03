import { test } from "node:test";
import assert from "node:assert/strict";
import { bubbleSize, clusterPoints } from "../../src/features/map/cluster";

const at = (id: string, x: number, y: number) => ({ id, x, y });
const ids = (groups: { id: string }[][]) => groups.map((g) => g.map((p) => p.id).join(","));

test("pins far apart on screen stay single", () => {
  const groups = clusterPoints([at("a", 0, 0), at("b", 200, 0), at("c", 0, 200)], 50);
  assert.deepEqual(ids(groups), ["a", "b", "c"]);
});

test("pins closer than the radius become one group", () => {
  const groups = clusterPoints([at("a", 100, 100), at("b", 120, 110), at("c", 90, 130), at("d", 400, 400)], 50);
  assert.deepEqual(ids(groups), ["a,b,c", "d"]);
});

test("pins on exactly the same spot are grouped", () => {
  const groups = clusterPoints([at("a", 10, 10), at("b", 10, 10)], 50);
  assert.deepEqual(ids(groups), ["a,b"]);
});

test("a pin joins the closest group start, across square borders", () => {
  // the radius-sized squares split at x = 50; b is just over the line from a
  const groups = clusterPoints([at("a", 48, 10), at("c", 140, 10), at("b", 52, 10), at("d", 120, 10)], 50);
  assert.deepEqual(ids(groups), ["a,b", "c,d"]);
});

test("every pin ends up in exactly one group", () => {
  const points = Array.from({ length: 500 }, (_, i) => at(`r${i}`, (i * 37) % 800, (i * 53) % 600));
  const groups = clusterPoints(points, 50);
  const seen = groups.flat().map((p) => p.id).sort();
  assert.deepEqual(seen, points.map((p) => p.id).sort());
});

test("group starts are never closer than the radius, so bubbles drawn there don't overlap", () => {
  const points = Array.from({ length: 500 }, (_, i) => at(`r${i}`, (i * 37) % 800, (i * 53) % 600));
  const starts = clusterPoints(points, 60).map((g) => g[0]);
  for (let i = 0; i < starts.length; i++) {
    for (let j = i + 1; j < starts.length; j++) {
      const d = Math.hypot(starts[i].x - starts[j].x, starts[i].y - starts[j].y);
      assert.ok(d >= 60, `${starts[i].id} and ${starts[j].id} are ${d.toFixed(1)} px apart`);
    }
  }
});

test("the same pins always give the same groups", () => {
  const points = Array.from({ length: 100 }, (_, i) => at(`r${i}`, (i * 37) % 300, (i * 53) % 300));
  assert.deepEqual(ids(clusterPoints(points, 50)), ids(clusterPoints(points, 50)));
});

test("bubbles get bigger where more reports are packed together", () => {
  assert.ok(bubbleSize(2) < bubbleSize(20));
  assert.ok(bubbleSize(20) < bubbleSize(100));
  assert.ok(bubbleSize(100) < bubbleSize(1000));
});
