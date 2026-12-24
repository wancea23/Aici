import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// createMap answers null in a browser without WebGL2, and TypeScript makes every caller handle it.
// A map made directly would throw there and take its whole page down.
test("every map is made by createMap", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
  const makers = files.filter((f) => readFileSync(join("src", f), "utf8").includes("new maplibregl.Map("));
  assert.deepEqual(makers, [join("features", "map", "setup.ts")]);
});
